/**
 * Browser-native (Web Crypto) mirror of `backend/src/utils/canonical-proof.ts`
 * and `contracts/quittance_receipt_hash/src/encoding.rs`.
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
 * Every byte must stay identical to the backend and Rust contract crate.
 */

export const RECEIPT_DOMAIN = 'Quittance/ReceiptHash/v1/STELLAR';
export const RECEIPT_VERSION = 1;
export const DIGEST_HEX_LENGTH = 64;

export const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
export const PUBLIC_PASSPHRASE = 'Public Global Stellar Network ; September 2015';

const STELLAR_SCALE = 7;
const STROOPS_PER_UNIT = 10_000_000n;
const MAX_STROOPS = 9_223_372_036_854_775_807n;

const utf8Encoder = new TextEncoder();

export type StellarNetworkName = 'TESTNET' | 'PUBLIC';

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
  /** Network label (`TESTNET` or `PUBLIC`). Defaults to `NEXT_PUBLIC_STELLAR_NETWORK`. */
  network?: string;
  /** Explicit Stellar network passphrase override (takes precedence over `network`). */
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

export function normalizeNetworkName(network?: string | null): StellarNetworkName | undefined {
  if (typeof network !== 'string') return undefined;
  const normalized = network.trim().toUpperCase();
  if (normalized === 'TESTNET') return 'TESTNET';
  if (normalized === 'PUBLIC' || normalized === 'MAINNET') return 'PUBLIC';
  return undefined;
}

export function networkPassphraseFor(network: StellarNetworkName): string {
  return network === 'PUBLIC' ? PUBLIC_PASSPHRASE : TESTNET_PASSPHRASE;
}

export function getConfiguredNetworkName(): StellarNetworkName {
  return normalizeNetworkName(process.env.NEXT_PUBLIC_STELLAR_NETWORK) ?? 'TESTNET';
}

export function resolveNetworkPassphrase(
  network?: string | null,
  networkPassphrase?: string | null,
): string {
  if (typeof networkPassphrase === 'string' && networkPassphrase.trim() !== '') {
    return networkPassphrase.trim();
  }
  const normalized = normalizeNetworkName(network);
  if (normalized) {
    return networkPassphraseFor(normalized);
  }
  return networkPassphraseFor(getConfiguredNetworkName());
}

function expandScientificNotation(value: string): string {
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(value);
  if (!match) return value;

  const [, sign, whole, fraction = '', exponentText = '0'] = match;
  const digits = whole + fraction;
  const decimalPosition = whole.length + Number(exponentText);

  if (decimalPosition <= 0) {
    return `${sign}0.${'0'.repeat(-decimalPosition)}${digits}`;
  }
  if (decimalPosition >= digits.length) {
    return `${sign}${digits}${'0'.repeat(decimalPosition - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPosition)}.${digits.slice(decimalPosition)}`;
}

/**
 * Exact decimal-to-stroops conversion matching `backend/src/utils/amount-compare.ts`.
 * Accepts non-negative decimals with up to 7 decimal places (including `0`).
 */
export function decimalAmountToStroops(value: string | number): bigint {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Amount must be finite');
  }
  const trimmed = expandScientificNotation(String(value).trim());
  if (!/^\d+(?:\.\d{0,7})?$/.test(trimmed)) {
    throw new Error('Amount must be a non-negative decimal with at most 7 decimal places');
  }
  const [whole, fraction = ''] = trimmed.split('.');
  const stroops =
    BigInt(whole) * STROOPS_PER_UNIT + BigInt(fraction.padEnd(STELLAR_SCALE, '0'));
  if (stroops > MAX_STROOPS) {
    throw new Error('Amount exceeds the signed int64 stroop limit');
  }
  return stroops;
}

function utf8Bytes(value: string): Uint8Array {
  return utf8Encoder.encode(value);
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

function hexTo32Bytes(hex: string): Uint8Array {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('Invoice has no valid payment transaction hash');
  }
  const bytes = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) {
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let index = 0; index < bytes.length; index += 1) {
    hex += bytes[index].toString(16).padStart(2, '0');
  }
  return hex;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.length;
  }
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function encodeField(tag: string, value: Uint8Array): Uint8Array {
  const tagBytes = utf8Bytes(tag);
  return concatBytes([u32be(tagBytes.length), tagBytes, u32be(value.length), value]);
}

function encodeOptional(value: string | null | undefined): Uint8Array {
  if (value === undefined || value === null) {
    return new Uint8Array([0x00]);
  }
  const bytes = utf8Bytes(value);
  return concatBytes([new Uint8Array([0x01]), u32be(bytes.length), bytes]);
}

/**
 * Extract the exact normalized field values that feed the canonical SHA-256
 * preimage so the verification UI can display them alongside the digest.
 */
export function getCanonicalDigestInputs(invoice: CanonicalReceiptInput): CanonicalDigestFields {
  if (!invoice.paymentTxHash || !/^[0-9a-fA-F]{64}$/.test(invoice.paymentTxHash)) {
    throw new Error('Invoice has no valid payment transaction hash');
  }

  const amountStroops = decimalAmountToStroops(invoice.amount);
  const assetCode = invoice.assetCode || 'XLM';
  const assetIssuer =
    assetCode === 'XLM'
      ? null
      : invoice.assetIssuer === undefined || invoice.assetIssuer === null
        ? null
        : invoice.assetIssuer;
  const ledger = (invoice.paymentLedger ?? invoice.ledger ?? 0) >>> 0;
  const networkPassphrase = resolveNetworkPassphrase(invoice.network, invoice.networkPassphrase);

  return {
    domain: RECEIPT_DOMAIN,
    version: RECEIPT_VERSION,
    networkPassphrase,
    txHash: invoice.paymentTxHash.toLowerCase(),
    ledger,
    seller: invoice.sellerPublicKey ?? '',
    payer: invoice.payerPublicKey ?? '',
    amount: String(invoice.amount),
    amountStroops: amountStroops.toString(),
    assetCode,
    assetIssuer,
    memo: invoice.memo === undefined || invoice.memo === null ? null : invoice.memo,
    invoiceId: invoice.id === undefined || invoice.id === null ? null : invoice.id,
  };
}

/** Build the exact byte preimage fed into SHA-256. */
export function buildCanonicalPreimage(invoice: CanonicalReceiptInput): Uint8Array {
  if (!invoice.paymentTxHash || !/^[0-9a-fA-F]{64}$/.test(invoice.paymentTxHash)) {
    throw new Error('Invoice has no valid payment transaction hash');
  }

  const domainBytes = utf8Bytes(RECEIPT_DOMAIN);
  const txHashBytes = hexTo32Bytes(invoice.paymentTxHash);
  const amountStroops = decimalAmountToStroops(invoice.amount);
  const assetCode = invoice.assetCode || 'XLM';
  const networkPassphrase = resolveNetworkPassphrase(invoice.network, invoice.networkPassphrase);
  const ledger = invoice.paymentLedger ?? invoice.ledger ?? 0;

  return concatBytes([
    u32be(domainBytes.length),
    domainBytes,
    u32be(RECEIPT_VERSION),
    encodeField('network', utf8Bytes(networkPassphrase)),
    encodeField('tx_hash', txHashBytes),
    encodeField('ledger', u32be(ledger)),
    encodeField('seller', utf8Bytes(invoice.sellerPublicKey ?? '')),
    encodeField('payer', utf8Bytes(invoice.payerPublicKey ?? '')),
    encodeField('amount', i64be(amountStroops)),
    encodeField('asset_code', utf8Bytes(assetCode)),
    encodeField('asset_issuer', encodeOptional(assetCode === 'XLM' ? undefined : invoice.assetIssuer)),
    encodeField('memo', encodeOptional(invoice.memo)),
    encodeField('invoice_id', encodeOptional(invoice.id)),
  ]);
}

/** Compute the domain-separated SHA-256 canonical receipt digest using Web Crypto. */
export async function computeReceiptDigest(invoice: CanonicalReceiptInput): Promise<string> {
  const preimage = buildCanonicalPreimage(invoice);
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API (crypto.subtle) is unavailable');
  }
  const copy = new Uint8Array(preimage.byteLength);
  copy.set(preimage);
  const hashBuffer = await subtle.digest('SHA-256', copy);
  return bytesToHex(new Uint8Array(hashBuffer));
}

export const computeCanonicalDigest = computeReceiptDigest;

export function isValidDigestHex(digest: unknown): digest is string {
  return typeof digest === 'string' && /^[0-9a-fA-F]{64}$/.test(digest.trim());
}
