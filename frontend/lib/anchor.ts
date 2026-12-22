import { Account, Contract, TransactionBuilder, BASE_FEE, Transaction, contract, rpc } from '@stellar/stellar-sdk';
import { signTransaction } from '@stellar/freighter-api';

import binding from '../../contracts/bindings/receipt-anchor.json';
import testnetDeployment from '../../deployments/testnet.json';
import publicDeployment from '../../deployments/public.json';
import localDeployment from '../../deployments/local.json';
import { loadAccount, getUserPublicKey, NETWORK_PASSPHRASE, server } from './stellar';

const anchorSpec = new contract.Spec(binding.entries);
const network = (process.env.NEXT_PUBLIC_STELLAR_NETWORK || 'TESTNET').trim().toUpperCase();
const manifests = { TESTNET: testnetDeployment, PUBLIC: publicDeployment, LOCAL: localDeployment };
const endpoints = {
  TESTNET: 'https://soroban-testnet.stellar.org',
  PUBLIC: 'https://rpc.stellar.org',
  LOCAL: 'http://localhost:8000/soroban/rpc',
};
const rpcUrl = process.env.NEXT_PUBLIC_STELLAR_RPC_URL || endpoints[network as keyof typeof endpoints];

export function configuredReceiptAnchorId(): string | undefined {
  const deployment = manifests[network as keyof typeof manifests] as
    { contracts: Record<string, { current?: { contractId?: string } }> } | undefined;
  return process.env.NEXT_PUBLIC_RECEIPT_ANCHOR_CONTRACT_ID?.trim() ||
    deployment?.contracts.quittance_receipt_hash?.current?.contractId;
}

export function hexToBytes(hex: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('Anchor digest must be 32 bytes of hex');
  return Buffer.from(hex, 'hex');
}

export function buildAnchorTransactionXdr(
  account: Account,
  contractId: string,
  invoiceId: string,
  digestHex: string,
): string {
  const receiptAnchor = new Contract(contractId);
  const args = anchorSpec.funcArgsToScVals('anchor', {
    seller: account.accountId(),
    invoice_id: invoiceId,
    digest: hexToBytes(digestHex),
  });
  return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(receiptAnchor.call('anchor', ...args))
    .setTimeout(180)
    .build()
    .toXDR();
}

export async function submitAnchorTransaction(
  contractId: string | undefined,
  invoiceId: string,
  digestHex: string,
): Promise<string> {
  const id = contractId || configuredReceiptAnchorId();
  if (!id || !rpcUrl) throw new Error('Receipt anchoring contract is not configured');

  const publicKey = await getUserPublicKey();
  if (!publicKey) throw new Error('Connect your wallet first');

  const endpoint = new URL(rpcUrl);
  const allowHttp = endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  const rpcServer = new rpc.Server(rpcUrl, { allowHttp });
  const account = await loadAccount(publicKey);
  const raw = buildAnchorTransactionXdr(account, id, invoiceId, digestHex);
  const prepared = await rpcServer.prepareTransaction(TransactionBuilder.fromXDR(raw, NETWORK_PASSPHRASE));
  const signedXdr = await signTransaction(prepared.toXDR(), { networkPassphrase: NETWORK_PASSPHRASE });
  const signed = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  if (!(signed instanceof Transaction)) throw new Error('Unexpected signed transaction format');
  const result = await rpcServer.sendTransaction(signed);
  if (result.status !== 'PENDING' && result.status !== 'DUPLICATE') {
    throw new Error('Stellar RPC did not accept the anchor transaction');
  }

  // The API verifies the receipt through Horizon, so wait until it is indexed.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const indexed = await server.transactions().transaction(result.hash).call();
      if (!indexed.successful) throw new Error('Stellar rejected the anchor transaction');
      return result.hash;
    } catch (error) {
      if ((error as { response?: { status?: number } }).response?.status !== 404) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`Anchor transaction ${result.hash} is awaiting Horizon confirmation`);
}
