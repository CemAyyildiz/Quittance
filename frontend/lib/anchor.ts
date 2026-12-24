/**
 * Build, sign and submit the single Soroban transaction that writes a receipt
 * anchor. The frontend holds the wallet: the server only computes/validates the
 * canonical digest and records the resulting transaction hash.
 *
 * The receipt contract's entry point is
 * `anchor(seller: Address, invoice_id: String, digest: Bytes)`. The seller is
 * the signing wallet, which must also authorize the call.
 */
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} from '@stellar/stellar-sdk';
import { signTransaction } from '@stellar/freighter-api';

import { getPublicConfig } from './config';
import { loadAccount, getUserPublicKey, NETWORK_PASSPHRASE, server } from './stellar';

const HORIZON_POLL_ATTEMPTS = 20;
const HORIZON_POLL_INTERVAL_MS = 1_000;

export function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('Anchor digest must be 32 bytes of hex');
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** The unsigned `anchor(seller, invoice_id, digest)` transaction. */
export function buildAnchorTransaction(
  account: Account,
  contractId: string,
  invoiceId: string,
  digestHex: string,
): Transaction {
  const receiptAnchor = new Contract(contractId);
  return new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      receiptAnchor.call(
        'anchor',
        new Address(account.accountId()).toScVal(),
        nativeToScVal(invoiceId, { type: 'string' }),
        nativeToScVal(hexToBytes(digestHex), { type: 'bytes' }),
      ),
    )
    .setTimeout(180)
    .build();
}

/** Raw (unsigned) XDR for `anchor(seller, invoice_id, digest)`. */
export function buildAnchorTransactionXdr(
  account: Account,
  contractId: string,
  invoiceId: string,
  digestHex: string,
): string {
  return buildAnchorTransaction(account, contractId, invoiceId, digestHex).toXDR();
}

function sorobanServer(): rpc.Server {
  const rpcUrl = getPublicConfig().sorobanRpcUrl;
  if (!rpcUrl) throw new Error('Soroban RPC is not configured');
  const endpoint = new URL(rpcUrl);
  const allowHttp =
    endpoint.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  return new rpc.Server(rpcUrl, { allowHttp });
}

/**
 * Simulate the anchor call through Soroban RPC (footprint, resource fee and
 * the seller's authorization entry), ask Freighter to sign it, submit it, and
 * wait until Horizon has indexed it so the API can verify the receipt.
 * Returns the transaction hash.
 */
export async function submitAnchorTransaction(
  contractId: string,
  invoiceId: string,
  digestHex: string,
): Promise<string> {
  if (!contractId) throw new Error('Receipt anchoring contract is not configured');

  const publicKey = await getUserPublicKey();
  if (!publicKey) throw new Error('Connect your wallet first');

  const rpcServer = sorobanServer();
  const loaded = await loadAccount(publicKey);
  const account = new Account(loaded.accountId(), loaded.sequenceNumber());
  const prepared = await rpcServer.prepareTransaction(
    buildAnchorTransaction(account, contractId, invoiceId, digestHex),
  );

  const signedXdr = await signTransaction(prepared.toXDR(), {
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  const signed = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  if (!(signed instanceof Transaction)) {
    throw new Error('Unexpected signed transaction format');
  }

  const result = await rpcServer.sendTransaction(signed);
  if (result.status !== 'PENDING' && result.status !== 'DUPLICATE') {
    throw new Error('Stellar RPC did not accept the anchor transaction');
  }

  // The API verifies the receipt through Horizon, so wait until it is indexed.
  for (let attempt = 0; attempt < HORIZON_POLL_ATTEMPTS; attempt += 1) {
    try {
      const indexed = await server.transactions().transaction(result.hash).call();
      if (!indexed.successful) throw new Error('Stellar rejected the anchor transaction');
      return result.hash;
    } catch (error) {
      if ((error as { response?: { status?: number } }).response?.status !== 404) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, HORIZON_POLL_INTERVAL_MS));
  }
  throw new Error(`Anchor transaction ${result.hash} is awaiting Horizon confirmation`);
}
