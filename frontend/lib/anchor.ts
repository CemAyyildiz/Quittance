/**
 * Build, sign and submit the single Soroban transaction that writes a receipt
 * anchor, and read an existing anchor back without a wallet. The frontend
 * holds the wallet for writes: the server only computes/validates the
 * canonical digest and records the resulting transaction hash.
 *
 * The receipt contract's entry points are
 * `anchor(seller: Address, invoice_id: String, digest: Bytes)` (the seller is
 * the signing wallet, which must also authorize the call) and
 * `get_anchor(seller: Address, invoice_id: String) -> Option<ReceiptAnchor>`.
 */
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  FeeBumpTransaction,
  StrKey,
  Transaction,
  TransactionBuilder,
  extractBaseAddress,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { getPublicConfig } from './config';
import { getFeeStats } from './feeStats';
import { loadAccount, getUserPublicKey, NETWORK_PASSPHRASE } from './stellar';
import { getActiveWalletAdapter } from './wallet/registry';

const SEND_RETRY_ATTEMPTS = 3;
const TX_POLL_ATTEMPTS = 30;
const TX_POLL_INTERVAL_MS = 1_000;

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function formatStroops(stroops: bigint): string {
  const scale = 10_000_000n;
  return `${stroops / scale}.${(stroops % scale).toString().padStart(7, '0')} XLM`;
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

/** Receipt fields accepted by `anchor_receipt(seller, fields)`. */
export interface ReceiptFieldsInput {
  networkPassphrase: string;
  txHash: string;
  ledger: number;
  seller: string;
  payer: string;
  /** Signed 64-bit amount in stroops, decimal string. */
  amountStroops: string;
  assetCode: string;
  assetIssuer?: string | null;
  memo?: string | null;
  invoiceId?: string | null;
}

function optionalString(value: string | null | undefined): xdr.ScVal {
  return value === undefined || value === null
    ? xdr.ScVal.scvVoid()
    : nativeToScVal(value, { type: 'string' });
}

/** `ReceiptProofFields` as a Soroban struct (a map with symbol keys). */
export function receiptFieldsScVal(fields: ReceiptFieldsInput): xdr.ScVal {
  const entry = (name: string, val: xdr.ScVal) =>
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
  return xdr.ScVal.scvMap([
    entry('network_passphrase', nativeToScVal(fields.networkPassphrase, { type: 'string' })),
    entry('tx_hash', nativeToScVal(hexToBytes(fields.txHash), { type: 'bytes' })),
    entry('ledger', nativeToScVal(fields.ledger, { type: 'u32' })),
    entry('seller', nativeToScVal(fields.seller, { type: 'string' })),
    entry('payer', nativeToScVal(fields.payer, { type: 'string' })),
    entry('amount_stroops', nativeToScVal(BigInt(fields.amountStroops), { type: 'i64' })),
    entry('asset_code', nativeToScVal(fields.assetCode, { type: 'string' })),
    entry('asset_issuer', optionalString(fields.assetIssuer)),
    entry('memo', optionalString(fields.memo)),
    entry('invoice_id', optionalString(fields.invoiceId)),
  ]);
}

/** The unsigned `anchor(seller, invoice_id, digest)` transaction. */
export function buildAnchorTransaction(
  account: Account,
  contractId: string,
  invoiceId: string,
  digestHex: string,
  feePerOpStroops: number | string = BASE_FEE,
): Transaction {
  const receiptAnchor = new Contract(contractId);
  return new TransactionBuilder(account, {
    fee: String(feePerOpStroops),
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

/**
 * The unsigned `anchor_receipt(seller, fields, expected_digest)` transaction.
 * `expectedDigestHex`, when given, makes the contract reject the call unless
 * the digest it recomputes from `fields` is exactly that value.
 */
export function buildReceiptAnchorTransaction(
  account: Account,
  contractId: string,
  fields: ReceiptFieldsInput,
  expectedDigestHex?: string,
  feePerOpStroops: number | string = BASE_FEE,
): Transaction {
  const receiptAnchor = new Contract(contractId);
  return new TransactionBuilder(account, {
    fee: String(feePerOpStroops),
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      receiptAnchor.call(
        'anchor_receipt',
        new Address(account.accountId()).toScVal(),
        receiptFieldsScVal(fields),
        expectedDigestHex === undefined
          ? xdr.ScVal.scvVoid()
          : nativeToScVal(hexToBytes(expectedDigestHex), { type: 'bytes' }),
      ),
    )
    .setTimeout(180)
    .build();
}

/** The unsigned `anchor_batch(seller, root, leaf_count)` transaction. */
export function buildBatchAnchorTransaction(
  account: Account,
  contractId: string,
  rootHex: string,
  leafCount: number,
  feePerOpStroops: number | string = BASE_FEE,
): Transaction {
  if (!Number.isInteger(leafCount) || leafCount <= 0) {
    throw new Error('A batch needs at least one leaf');
  }
  const receiptAnchor = new Contract(contractId);
  return new TransactionBuilder(account, {
    fee: String(feePerOpStroops),
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      receiptAnchor.call(
        'anchor_batch',
        new Address(account.accountId()).toScVal(),
        nativeToScVal(hexToBytes(rootHex), { type: 'bytes' }),
        nativeToScVal(leafCount, { type: 'u32' }),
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
  feePerOpStroops: number | string = BASE_FEE,
): string {
  return buildAnchorTransaction(account, contractId, invoiceId, digestHex, feePerOpStroops).toXDR();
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
 * the seller's authorization entry), ask the selected wallet to sign it, submit it, and
 * wait until Soroban RPC reports finality so the API can verify the envelope.
 * Returns the transaction hash.
 */
async function submitWalletTransaction(
  build: (account: Account, feePerOpStroops: number | string) => Transaction,
): Promise<string> {
  const publicKey = await getUserPublicKey();
  if (!publicKey) throw new Error('Connect your wallet first');

  const rpcServer = sorobanServer();
  const [loaded, feeStats] = await Promise.all([
    loadAccount(publicKey),
    getFeeStats({ horizonUrl: getPublicConfig().horizonUrl }),
  ]);
  const account = new Account(loaded.accountId(), loaded.sequenceNumber());
  const prepared = await rpcServer.prepareTransaction(build(account, feeStats.bids.typical));
  const totalFee = BigInt(prepared.fee);
  const inclusionFee = BigInt(feeStats.bids.typical);
  if (totalFee < inclusionFee) {
    throw new Error('Soroban RPC returned an invalid anchor fee estimate');
  }
  const resourceFee = totalFee - inclusionFee;
  if (
    typeof window !== 'undefined' &&
    !window.confirm(
      `Estimated anchor fees — Soroban resources: ${formatStroops(resourceFee)}; ` +
        `transaction inclusion: ${formatStroops(inclusionFee)}. Continue to your wallet?`,
    )
  ) {
    throw new Error('Anchor signing was cancelled');
  }

  const signedXdr = await (await getActiveWalletAdapter()).signTransaction(prepared.toXDR(), {
    networkPassphrase: NETWORK_PASSPHRASE,
    address: publicKey,
  });
  const signed = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  if (!(signed instanceof Transaction)) {
    throw new Error('Unexpected signed transaction format');
  }

  let result: Awaited<ReturnType<typeof rpcServer.sendTransaction>>;
  for (let attempt = 0; ; attempt += 1) {
    result = await rpcServer.sendTransaction(signed);
    if (result.status !== 'TRY_AGAIN_LATER') break;
    if (attempt + 1 >= SEND_RETRY_ATTEMPTS) {
      throw new Error('Stellar RPC is busy; retry anchoring in a moment');
    }
    await wait((attempt + 1) * 500);
  }
  if (result.status === 'ERROR') {
    throw new Error(
      result.errorResult?.toString() || 'Stellar RPC rejected the anchor transaction',
    );
  }
  if (result.status !== 'PENDING' && result.status !== 'DUPLICATE') {
    throw new Error(`Unexpected Stellar RPC submission status: ${result.status}`);
  }

  for (let attempt = 0; attempt < TX_POLL_ATTEMPTS; attempt += 1) {
    const transaction = await rpcServer.getTransaction(result.hash);
    if (transaction.status === 'SUCCESS') return result.hash;
    if (transaction.status === 'FAILED') {
      throw new Error('Stellar rejected the anchor transaction');
    }
    await wait(TX_POLL_INTERVAL_MS);
  }
  throw new Error(`Anchor transaction ${result.hash} is awaiting Soroban RPC finality`);
}

/** Submit `anchor(seller, invoice_id, digest)` and return its hash. */
export async function submitAnchorTransaction(
  contractId: string,
  invoiceId: string,
  digestHex: string,
): Promise<string> {
  if (!contractId) throw new Error('Receipt anchoring contract is not configured');
  return submitWalletTransaction((account, feePerOpStroops) =>
    buildAnchorTransaction(account, contractId, invoiceId, digestHex, feePerOpStroops),
  );
}

/** Submit `anchor_receipt(seller, fields, expected_digest)` and return its hash. */
export async function submitReceiptAnchorTransaction(
  contractId: string,
  fields: ReceiptFieldsInput,
  expectedDigestHex?: string,
): Promise<string> {
  if (!contractId) throw new Error('Receipt anchoring contract is not configured');
  return submitWalletTransaction((account, feePerOpStroops) =>
    buildReceiptAnchorTransaction(account, contractId, fields, expectedDigestHex, feePerOpStroops),
  );
}

/** Submit `anchor_batch(seller, root, leaf_count)` and return its hash. */
export async function submitBatchAnchorTransaction(
  contractId: string,
  rootHex: string,
  leafCount: number,
): Promise<string> {
  if (!contractId) throw new Error('Receipt anchoring contract is not configured');
  return submitWalletTransaction((account, feePerOpStroops) =>
    buildBatchAnchorTransaction(account, contractId, rootHex, leafCount, feePerOpStroops),
  );
}

// ---------------------------------------------------------------------------
// Wallet-free reads (public receipt verification)
// ---------------------------------------------------------------------------

/**
 * A valid all-zero Ed25519 account used only as the source of unsigned,
 * zero-fee read-only simulations. It never signs or submits anything.
 */
export const SIMULATION_SOURCE_ACCOUNT =
  'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

export interface AnchorLookup {
  contractId: string;
  /** The seller the anchor is keyed by (`G...`). */
  seller: string;
  invoiceId: string;
}

export type AnchorReadResult =
  | { status: 'anchored'; contractId: string; digest: string }
  | { status: 'not_anchored'; contractId?: string }
  | { status: 'invoice_mismatch'; contractId: string; digest: string; invoiceId: string }
  | { status: 'archived'; contractId: string }
  | { status: 'unconfigured' }
  | { status: 'unavailable'; contractId?: string; detail?: string };

export interface ReadAnchoredReceiptOptions {
  networkPassphrase?: string;
  /** Injected in tests; defaults to a server for the configured Soroban RPC. */
  rpcServer?: Pick<rpc.Server, 'simulateTransaction'>;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function baseAccount(address: string): string {
  return StrKey.isValidMed25519PublicKey(address) ? extractBaseAddress(address) : address;
}

/**
 * Unsigned, zero-fee read-only transaction calling
 * `get_anchor(seller, invoice_id)` from a throwaway source account.
 */
export function buildGetAnchorTransaction(
  lookup: AnchorLookup,
  networkPassphrase: string = NETWORK_PASSPHRASE,
): Transaction {
  return new TransactionBuilder(new Account(SIMULATION_SOURCE_ACCOUNT, '0'), {
    fee: '0',
    networkPassphrase,
  })
    .addOperation(
      new Contract(lookup.contractId).call(
        'get_anchor',
        new Address(lookup.seller).toScVal(),
        nativeToScVal(lookup.invoiceId, { type: 'string' }),
      ),
    )
    .setTimeout(30)
    .build();
}

/**
 * Decode the `Option<ReceiptAnchor>` returned by `get_anchor`:
 * `null` for `None`, otherwise the stored digest and invoice id.
 * Throws when the value is not a `ReceiptAnchor`.
 */
export function parseAnchorReturnValue(
  retval: xdr.ScVal | undefined,
): { digest: string; invoiceId: string } | null {
  if (!retval) return null;
  const native = scValToNative(retval) as unknown;
  if (native === null || native === undefined) return null;
  const record = native as { digest?: unknown; invoice_id?: unknown };
  const digest = ArrayBuffer.isView(record.digest)
    ? new Uint8Array(record.digest.buffer, record.digest.byteOffset, record.digest.byteLength)
    : undefined;
  if (!digest || digest.length !== 32 || typeof record.invoice_id !== 'string') {
    throw new Error('Unexpected get_anchor return value');
  }
  return { digest: bytesToHex(digest), invoiceId: record.invoice_id };
}

/**
 * Read the anchor stored for `(seller, invoice_id)` by simulating
 * `get_anchor` through the configured Soroban RPC (no wallet, signature or
 * fee). The stored invoice id must equal the one looked up.
 */
export async function readAnchoredReceipt(
  lookup: AnchorLookup,
  options: ReadAnchoredReceiptOptions = {},
): Promise<AnchorReadResult> {
  const { contractId } = lookup;
  let rpcServer = options.rpcServer;
  if (!rpcServer) {
    const rpcUrl = getPublicConfig().sorobanRpcUrl;
    if (!rpcUrl) return { status: 'unconfigured' };
    const endpoint = new URL(rpcUrl);
    const allowHttp =
      endpoint.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    rpcServer = new rpc.Server(rpcUrl, { allowHttp });
  }

  let tx: Transaction;
  try {
    tx = buildGetAnchorTransaction(lookup, options.networkPassphrase ?? NETWORK_PASSPHRASE);
  } catch (error) {
    return { status: 'unavailable', contractId, detail: (error as Error)?.message };
  }

  try {
    const simulation = await rpcServer.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(simulation)) {
      if (/archiv|restor|evict/i.test(simulation.error ?? '')) {
        return { status: 'archived', contractId };
      }
      return { status: 'unavailable', contractId, detail: simulation.error };
    }
    if (rpc.Api.isSimulationRestore(simulation)) {
      return { status: 'archived', contractId };
    }
    if (!rpc.Api.isSimulationSuccess(simulation)) {
      return { status: 'unavailable', contractId };
    }
    const decoded = parseAnchorReturnValue(simulation.result?.retval);
    if (!decoded) return { status: 'not_anchored', contractId };
    if (decoded.invoiceId !== lookup.invoiceId) {
      return { status: 'invoice_mismatch', contractId, ...decoded };
    }
    return { status: 'anchored', contractId, digest: decoded.digest };
  } catch (error) {
    return {
      status: 'unavailable',
      contractId,
      detail: error instanceof Error ? error.message : undefined,
    };
  }
}

/**
 * Find the seller's `anchor(seller, invoice_id, digest)` call in a signed
 * transaction envelope. Returns the contract it targeted and the digest it
 * wrote, or `null` when the envelope is not that call by that seller.
 */
export function findAnchorInvocation(
  envelopeXdr: string,
  expected: { seller: string; invoiceId: string },
  networkPassphrase: string = NETWORK_PASSPHRASE,
): { contractId: string; digest: string } | null {
  let transaction: Transaction;
  try {
    const decoded = TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase);
    transaction = decoded instanceof FeeBumpTransaction ? decoded.innerTransaction : decoded;
  } catch {
    return null;
  }
  if (baseAccount(transaction.source) !== expected.seller) return null;

  let sellerArg: string;
  let invoiceArg: string;
  try {
    sellerArg = new Address(expected.seller).toScVal().toXDR('base64');
    invoiceArg = nativeToScVal(expected.invoiceId, { type: 'string' }).toXDR('base64');
  } catch {
    return null;
  }
  for (const operation of transaction.operations) {
    if (operation.type !== 'invokeHostFunction') continue;
    if (operation.func.switch().name !== 'hostFunctionTypeInvokeContract') continue;
    const call = operation.func.invokeContract();
    if (call.functionName().toString() !== 'anchor') continue;
    const args = call.args();
    if (args.length !== 3) continue;
    if (args[0].toXDR('base64') !== sellerArg || args[1].toXDR('base64') !== invoiceArg) continue;
    let digest: Uint8Array;
    try {
      digest = args[2].bytes();
    } catch {
      continue;
    }
    if (digest.length !== 32) continue;
    return {
      contractId: Address.fromScAddress(call.contractAddress()).toString(),
      digest: bytesToHex(digest),
    };
  }
  return null;
}
