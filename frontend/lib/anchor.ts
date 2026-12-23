/**
 * Build and sign the single Soroban transaction that writes a receipt anchor,
 * and perform wallet-free read-only simulations to verify an existing anchor.
 * The frontend holds the wallet for writes: the server only computes/validates
 * the canonical digest and records the resulting transaction hash.
 */
import {
  Account,
  Contract,
  TransactionBuilder,
  BASE_FEE,
  nativeToScVal,
  rpc,
  scValToNative,
  type Transaction,
  type xdr,
} from '@stellar/stellar-sdk';
import { signTransaction } from '@stellar/freighter-api';

import { loadAccount, getUserPublicKey, NETWORK_PASSPHRASE, server } from './stellar';
import { getConfiguredNetworkName, networkPassphraseFor } from './receiptDigest';

/**
 * Valid zero-bytes Ed25519 Stellar public key used solely as a throwaway
 * source account for unsigned, zero-fee read-only Soroban simulations.
 */
export const SIMULATION_SOURCE_ACCOUNT =
  'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

export interface AnchorReadConfig {
  rpcUrl?: string;
  contractId?: string;
}

export interface AnchoredRecord {
  digest: string;
  invoiceId?: string;
}

export type AnchorReadResult =
  | { status: 'anchored'; digest: string; invoiceId?: string }
  | { status: 'not_anchored' }
  | { status: 'archived'; message: string; digest?: string; invoiceId?: string }
  | { status: 'unconfigured'; missing: Array<'rpcUrl' | 'contractId'>; message: string }
  | { status: 'unavailable'; message: string };

export interface ReadAnchoredReceiptOptions {
  rpcUrl?: string;
  contractId?: string;
  networkPassphrase?: string;
  rpcServer?: Pick<rpc.Server, 'simulateTransaction'>;
}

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

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/** Read Soroban RPC URL and anchor contract ID from public frontend env vars. */
export function getAnchorReadConfig(): AnchorReadConfig {
  const rpcUrl = (
    process.env.NEXT_PUBLIC_SOROBAN_RPC_URL ||
    process.env.NEXT_PUBLIC_RPC_URL ||
    ''
  ).trim();
  const contractId = (
    process.env.NEXT_PUBLIC_ANCHOR_CONTRACT_ID ||
    process.env.NEXT_PUBLIC_RECEIPT_ANCHOR_CONTRACT_ID ||
    ''
  ).trim();
  return {
    rpcUrl: rpcUrl || undefined,
    contractId: contractId || undefined,
  };
}

/**
 * Build an unsigned, zero-fee read-only transaction calling
 * `get_anchor(invoice_id: String)` with a throwaway source account.
 */
export function buildGetAnchorTransaction(
  contractId: string,
  invoiceId: string,
  networkPassphrase: string = networkPassphraseFor(getConfiguredNetworkName()),
): Transaction {
  const contract = new Contract(contractId);
  const sourceAccount = new Account(SIMULATION_SOURCE_ACCOUNT, '0');
  return new TransactionBuilder(sourceAccount, {
    fee: '0',
    networkPassphrase,
  })
    .addOperation(
      contract.call('get_anchor', nativeToScVal(invoiceId, { type: 'string' })),
    )
    .setTimeout(30)
    .build();
}

/** Decode the `Option<ReceiptAnchor>` ScVal returned by `get_anchor`. */
export function parseAnchorReturnValue(retval: xdr.ScVal | undefined): AnchoredRecord | null {
  if (!retval) return null;

  let native: unknown;
  try {
    native = scValToNative(retval);
  } catch {
    return null;
  }

  if (native === null || native === undefined) {
    return null;
  }

  if (native instanceof Uint8Array && native.length === 32) {
    return { digest: bytesToHex(native) };
  }

  if (typeof native === 'string' && /^[0-9a-fA-F]{64}$/.test(native.trim())) {
    return { digest: native.trim().toLowerCase() };
  }

  if (typeof native === 'object') {
    const record = native as { digest?: unknown; invoice_id?: unknown; invoiceId?: unknown };
    const rawDigest = record.digest;
    const invoiceId =
      typeof record.invoice_id === 'string'
        ? record.invoice_id
        : typeof record.invoiceId === 'string'
          ? record.invoiceId
          : undefined;

    if (rawDigest instanceof Uint8Array && rawDigest.length === 32) {
      return { digest: bytesToHex(rawDigest), invoiceId };
    }
    if (typeof rawDigest === 'string' && /^[0-9a-fA-F]{64}$/.test(rawDigest.trim())) {
      return { digest: rawDigest.trim().toLowerCase(), invoiceId };
    }
  }

  return null;
}

/**
 * Read the anchored canonical digest for `invoiceId` via a simulated read-only
 * Soroban RPC call (no wallet, no signature, no fee, throwaway source account).
 */
export async function readAnchoredReceipt(
  invoiceId: string,
  options?: ReadAnchoredReceiptOptions,
): Promise<AnchorReadResult> {
  const envConfig = getAnchorReadConfig();
  const rpcUrl = options?.rpcUrl?.trim() || envConfig.rpcUrl;
  const contractId = options?.contractId?.trim() || envConfig.contractId;

  const missing: Array<'rpcUrl' | 'contractId'> = [];
  if (!rpcUrl && !options?.rpcServer) missing.push('rpcUrl');
  if (!contractId) missing.push('contractId');

  if (missing.length > 0) {
    const labels = missing.map((item) =>
      item === 'rpcUrl' ? 'Soroban RPC URL' : 'anchor contract ID',
    );
    return {
      status: 'unconfigured',
      missing,
      message: `On-chain anchor lookup is not configured (missing ${labels.join(' and ')}).`,
    };
  }

  let tx: Transaction;
  try {
    tx = buildGetAnchorTransaction(
      contractId!,
      invoiceId,
      options?.networkPassphrase ?? networkPassphraseFor(getConfiguredNetworkName()),
    );
  } catch (error) {
    return {
      status: 'unavailable',
      message:
        error instanceof Error
          ? `Invalid anchor contract configuration: ${error.message}`
          : 'Invalid anchor contract configuration.',
    };
  }

  try {
    const rpcClient =
      options?.rpcServer ??
      new rpc.Server(rpcUrl!, {
        allowHttp: rpcUrl!.startsWith('http://'),
      });
    const simulation = await rpcClient.simulateTransaction(tx);

    if (rpc.Api.isSimulationRestore(simulation)) {
      const decoded = parseAnchorReturnValue(simulation.result?.retval);
      return {
        status: 'archived',
        message:
          'The on-chain anchor entry is archived on Stellar and must be restored before it can be verified as live.',
        ...(decoded ? { digest: decoded.digest, invoiceId: decoded.invoiceId } : {}),
      };
    }

    if (rpc.Api.isSimulationError(simulation)) {
      const errorText = simulation.error || 'Anchor contract simulation failed.';
      if (/archiv|expir|restor|evict/i.test(errorText)) {
        return {
          status: 'archived',
          message: `The on-chain anchor entry is archived: ${errorText}`,
        };
      }
      return {
        status: 'unavailable',
        message: errorText,
      };
    }

    if (rpc.Api.isSimulationSuccess(simulation)) {
      const decoded = parseAnchorReturnValue(simulation.result?.retval);
      if (!decoded) {
        return { status: 'not_anchored' };
      }
      return {
        status: 'anchored',
        digest: decoded.digest,
        invoiceId: decoded.invoiceId,
      };
    }

    return {
      status: 'unavailable',
      message: 'Unexpected response from Soroban RPC.',
    };
  } catch (error) {
    return {
      status: 'unavailable',
      message:
        error instanceof Error
          ? error.message
          : 'Unable to reach Soroban RPC to check the on-chain anchor.',
    };
  }
}

/** Build the raw (unsigned) XDR for `anchor(invoice_id: String, digest: Bytes)`. */
export function buildAnchorTransactionXdr(
  account: any,
  contractId: string,
  invoiceId: string,
  digestHex: string,
): string {
  const contract = new Contract(contractId);
  return new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      contract.call(
        'anchor',
        nativeToScVal(invoiceId, { type: 'string' }),
        nativeToScVal(hexToBytes(digestHex), { type: 'bytes' }),
      ),
    )
    .setTimeout(180)
    .build()
    .toXDR();
}

/** Ask Freighter to sign and submit the anchor transaction. Returns its hash. */
export async function submitAnchorTransaction(
  contractId: string,
  invoiceId: string,
  digestHex: string,
): Promise<string> {
  const publicKey = await getUserPublicKey();
  if (!publicKey) throw new Error('Connect your wallet first');

  const account = await loadAccount(publicKey);
  const xdr = buildAnchorTransactionXdr(account, contractId, invoiceId, digestHex);
  const signedXdr = await signTransaction(xdr, {
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  const signedTx = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  const result = await server.submitTransaction(signedTx as any);
  return result.hash;
}
