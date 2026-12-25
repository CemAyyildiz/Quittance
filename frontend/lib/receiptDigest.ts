/**
 * Browser mirror of `backend/src/utils/canonical-proof.ts` and
 * `contracts/quittance_receipt_hash/src/encoding.rs`.
 *
 * Byte layout (big-endian lengths and integers):
 *   SHA256(
 *     u32_be(len(domain)) || domain_bytes ||
 *     u32_be(version) ||
 *     field("network",      passphrase_utf8) ||
 *     field("tx_hash",      tx_hash_32_bytes) ||
 *     field("ledger",       u32_be(ledger)) ||
 *     field("seller",       seller_utf8) ||
 *     field("payer",        payer_utf8) ||
 *     field("amount",       i64_be(amount_stroops)) ||
 *     field("asset_code",   asset_code_utf8) ||
 *     field("asset_issuer", optional(asset_code === "XLM" ? undefined : asset_issuer)) ||
 *     field("memo",         optional(memo)) ||
 *     field("invoice_id",   optional(id))
 *   )
 *
 * Every byte must stay identical to the backend and the Rust crate; the
 * shared vectors in `testdata/shared-vectors.json` pin the layout.
 * Amounts are converted with the app's exact `amountToStroops`, and SHA-256
 * is the SDK's `hash`, as in `invoiceKey.ts`.
 */
import { Buffer } from 'buffer';
import { Networks, hash } from '@stellar/stellar-sdk';

import { getPublicConfig } from './config';
import { amountToStroops } from './formatStroops';

/** Scheme identifier of the single receipt digest (#1263), named wherever it appears. */
export const RECEIPT_DIGEST_SCHEME = 'quittance-receipt-v1' as const;

export const RECEIPT_DOMAIN = 'Quittance/ReceiptHash/v1/STELLAR';
export const RECEIPT_VERSION = 1;
export const DIGEST_HEX_LENGTH = 64;

export const TESTNET_PASSPHRASE = Networks.TESTNET;
export const PUBLIC_PASSPHRASE = Networks.PUBLIC;
/** The Compose development chain (`next dev` only), as in `stellar.ts`. */
export const LOCAL_PASSPHRASE = Networks.STANDALONE;

const TX_HASH = /^[0-9a-fA-F]{64}$/;
const utf8Encoder = new TextEncoder();

export type StellarNetworkName = 'TESTNET' | 'PUBLIC' | 'LOCAL';

export interface CanonicalReceiptInput {
  id?: string | null;
  paymentTxHash?: string;
  paymentLedger?: number;
  /** Ledger sequence stored on the invoice by `markAsPaid`. */
  ledger?: number;
  sellerPublicKey: string;
  payerPublicKey?: string;
  amount: number | string;
  assetCode: string;
  assetIssuer?: string | null;
  memo?: string | null;
  /** Network passphrase; defaults to the configured network's. */
  networkPassphrase?: string;
}

export interface CanonicalDigestFields {
  domain: string;
  version: number;
  networkPassphrase: string;
  txHash: string;
  ledger: number;
  seller: string;
  payer: string;
  amount: string;
  amountStroops: string;
  assetCode: string;
  assetIssuer: string | null;
  memo: string | null;
  invoiceId: string | null;
}

/** `TESTNET` / `PUBLIC` / `LOCAL` (case-insensitive) or undefined for anything else. */
export function normalizeNetworkName(network?: string | null): StellarNetworkName | undefined {
  if (typeof network !== 'string') return undefined;
  const normalized = network.trim().toUpperCase();
  return normalized === 'TESTNET' || normalized === 'PUBLIC' || normalized === 'LOCAL'
    ? normalized
    : undefined;
}

export function networkPassphraseFor(network: StellarNetworkName): string {
  if (network === 'PUBLIC') return PUBLIC_PASSPHRASE;
  if (network === 'LOCAL') return LOCAL_PASSPHRASE;
  return TESTNET_PASSPHRASE;
}

/** The network this app is configured for (validated public config). */
export function getConfiguredNetworkName(): StellarNetworkName {
  return getPublicConfig().network;
}

/**
 * Exact amount in stroops. Throws for anything `amountToStroops` rejects
 * (non-decimal text, more than 7 decimals, zero, or above the i64 limit).
 */
export function receiptAmountStroops(amount: string | number | null | undefined): bigint {
  const stroops = amountToStroops(amount);
  if (stroops === undefined) {
    throw new Error('Amount must be a positive decimal with at most 7 decimal places');
  }
  return BigInt(stroops);
}

function u32be(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, false);
  return bytes;
}

function i64be(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  let remaining = BigInt.asIntN(64, value);
  for (let index = 7; index >= 0; index -= 1) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function field(tag: string, value: Uint8Array): Uint8Array {
  const tagBytes = utf8Encoder.encode(tag);
  return concatBytes([u32be(tagBytes.length), tagBytes, u32be(value.length), value]);
}

function optional(value: string | null | undefined): Uint8Array {
  if (value === undefined || value === null) return new Uint8Array([0x00]);
  const bytes = utf8Encoder.encode(value);
  return concatBytes([new Uint8Array([0x01]), u32be(bytes.length), bytes]);
}

/**
 * The exact normalized values that feed the canonical preimage, for display
 * next to the digest. Throws on an invalid transaction hash or amount.
 */
export function getCanonicalDigestInputs(invoice: CanonicalReceiptInput): CanonicalDigestFields {
  if (!invoice.paymentTxHash || !TX_HASH.test(invoice.paymentTxHash)) {
    throw new Error('Invoice has no valid payment transaction hash');
  }
  const assetCode = invoice.assetCode || 'XLM';
  return {
    domain: RECEIPT_DOMAIN,
    version: RECEIPT_VERSION,
    networkPassphrase:
      invoice.networkPassphrase ?? networkPassphraseFor(getConfiguredNetworkName()),
    txHash: invoice.paymentTxHash.toLowerCase(),
    ledger: (invoice.paymentLedger ?? invoice.ledger ?? 0) >>> 0,
    seller: invoice.sellerPublicKey ?? '',
    payer: invoice.payerPublicKey ?? '',
    amount: String(invoice.amount),
    amountStroops: receiptAmountStroops(invoice.amount).toString(),
    assetCode,
    assetIssuer: assetCode === 'XLM' ? null : invoice.assetIssuer ?? null,
    memo: invoice.memo ?? null,
    invoiceId: invoice.id ?? null,
  };
}

/** The exact byte preimage fed into SHA-256. */
export function buildCanonicalPreimage(invoice: CanonicalReceiptInput): Uint8Array {
  const inputs = getCanonicalDigestInputs(invoice);
  const domainBytes = utf8Encoder.encode(RECEIPT_DOMAIN);
  return concatBytes([
    u32be(domainBytes.length),
    domainBytes,
    u32be(RECEIPT_VERSION),
    field('network', utf8Encoder.encode(inputs.networkPassphrase)),
    field('tx_hash', hexToBytes(inputs.txHash)),
    field('ledger', u32be(inputs.ledger)),
    field('seller', utf8Encoder.encode(inputs.seller)),
    field('payer', utf8Encoder.encode(inputs.payer)),
    field('amount', i64be(BigInt(inputs.amountStroops))),
    field('asset_code', utf8Encoder.encode(inputs.assetCode)),
    field('asset_issuer', optional(inputs.assetIssuer)),
    field('memo', optional(inputs.memo)),
    field('invoice_id', optional(inputs.invoiceId)),
  ]);
}

/** Domain-separated SHA-256 canonical receipt digest (lowercase hex). */
export async function computeReceiptDigest(invoice: CanonicalReceiptInput): Promise<string> {
  return hash(Buffer.from(buildCanonicalPreimage(invoice))).toString('hex');
}

export function isValidDigestHex(digest: unknown): digest is string {
  return typeof digest === 'string' && TX_HASH.test(digest.trim());
}

export interface ReceiptDigest {
  scheme: typeof RECEIPT_DIGEST_SCHEME;
  hex: string;
}

/**
 * Exactly the inputs of the `quittance-receipt-v1` digest, published by the
 * API as `receiptFields` next to `receiptDigest` so a client can recompute
 * it. Byte layout documented in docs/PROOF_FIELDS.md and pinned by
 * fixtures/receipt-digest.json (backend, frontend and Rust tests).
 */
export interface ReceiptFields {
  networkPassphrase: string;
  /** Lowercase 64-char hex hash of the settling payment. */
  paymentTxHash: string;
  ledger: number;
  /** Base account for a muxed seller, never the muxed address itself. */
  sellerPublicKey: string;
  sellerIsBaseAccountForMuxedAddress: boolean;
  payerPublicKey: string;
  /** Decimal string: stroops are an i64 and may exceed a JSON number. */
  amountStroops: string;
  assetCode: string;
  assetIssuer: string | null;
  memo: string | null;
  invoiceId: string | null;
}

function validateReceiptFields(fields: ReceiptFields): ReceiptFields {
  if (!fields.networkPassphrase?.trim()) {
    throw new Error('Receipt digest requires the network passphrase');
  }
  if (!TX_HASH.test(fields.paymentTxHash ?? '')) {
    throw new Error('Invoice has no valid payment transaction hash');
  }
  if (!Number.isInteger(fields.ledger) || fields.ledger < 1 || fields.ledger > 0xffffffff) {
    throw new Error('Receipt digest requires the ledger sequence of the settling payment');
  }
  if (!fields.sellerPublicKey?.trim()) {
    throw new Error('Receipt digest requires the seller public key');
  }
  if (!fields.payerPublicKey?.trim()) {
    throw new Error('Receipt digest requires the payer public key');
  }
  if (!/^\d+$/.test(fields.amountStroops ?? '') || BigInt(fields.amountStroops) > 9223372036854775807n) {
    throw new Error('Receipt digest requires the amount in stroops as a non-negative i64 decimal string');
  }
  if (!fields.assetCode?.trim()) {
    throw new Error('Receipt digest requires the asset code');
  }
  if (fields.assetCode === 'XLM') {
    if (fields.assetIssuer) {
      throw new Error('Native XLM has no asset issuer in the receipt digest');
    }
  } else if (!fields.assetIssuer?.trim()) {
    throw new Error(`Receipt digest requires the issuer for credit asset ${fields.assetCode}`);
  }
  return {
    ...fields,
    paymentTxHash: fields.paymentTxHash.toLowerCase(),
    assetIssuer: fields.assetCode === 'XLM' ? null : fields.assetIssuer,
    memo: fields.memo ?? null,
    invoiceId: fields.invoiceId ?? null,
  };
}

/**
 * The exact SHA-256 preimage of the `quittance-receipt-v1` digest from its
 * published fields. Unlike `buildCanonicalPreimage` (display/verify helper),
 * missing inputs are rejected instead of defaulted to ledger 0 / empty payer.
 */
export function buildReceiptDigestPreimage(fields: ReceiptFields): Uint8Array {
  const valid = validateReceiptFields(fields);
  const domainBytes = utf8Encoder.encode(RECEIPT_DOMAIN);
  return concatBytes([
    u32be(domainBytes.length),
    domainBytes,
    u32be(RECEIPT_VERSION),
    field('network', utf8Encoder.encode(valid.networkPassphrase)),
    field('tx_hash', hexToBytes(valid.paymentTxHash)),
    field('ledger', u32be(valid.ledger)),
    field('seller', utf8Encoder.encode(valid.sellerPublicKey)),
    field('payer', utf8Encoder.encode(valid.payerPublicKey)),
    field('amount', i64be(BigInt(valid.amountStroops))),
    field('asset_code', utf8Encoder.encode(valid.assetCode)),
    field('asset_issuer', optional(valid.assetIssuer)),
    field('memo', optional(valid.memo)),
    field('invoice_id', optional(valid.invoiceId)),
  ]);
}

/** Recompute the `quittance-receipt-v1` hex digest from its published fields. */
export async function computeReceiptDigestHex(fields: ReceiptFields): Promise<string> {
  return hash(Buffer.from(buildReceiptDigestPreimage(fields))).toString('hex');
}
