/**
 * The single Quittance receipt digest, scheme `quittance-receipt-v1`
 * (issue #1263).
 *
 * This is the TypeScript mirror of contracts/quittance_receipt_hash's
 * tagged binary encoding. The byte layout here MUST stay identical to
 * `src/encoding.rs` in that crate (domain block, then version, then tagged
 * length-prefixed fields); it is documented in docs/PROOF_FIELDS.md and
 * pinned by the shared vectors in fixtures/receipt-digest.json, which the
 * backend tests, the frontend tests and the Rust crate all consume.
 *
 * The same digest is published by `toInvoiceDTO` as `receiptDigest`,
 * returned by `GET /api/invoices/:id/proof-digest`, validated by the anchor
 * routes and written on chain by the seller, so one byte of drift would
 * make every anchor fail. Changing the layout requires a new scheme name.
 */
import { createHash } from 'crypto';

import { extractBaseAddress, StrKey } from '@stellar/stellar-sdk';

import { NETWORK_PASSPHRASE } from '../config/stellar';
import { getConfig } from '../config/env';
import { normalizeStroops } from './amount-compare';

/** Explicit scheme identifier published wherever the receipt digest appears. */
export const RECEIPT_DIGEST_SCHEME = 'quittance-receipt-v1' as const;

export const RECEIPT_DOMAIN = 'Quittance/ReceiptHash/v1/STELLAR';
export const RECEIPT_VERSION = 1;
export const DIGEST_HEX_LENGTH = 64;

/** Full Stellar network passphrases, keyed by the DTO network label. */
export const NETWORK_PASSPHRASES = {
  TESTNET: 'Test SDF Network ; September 2015',
  PUBLIC: 'Public Global Stellar Network ; September 2015',
} as const;

export function passphraseForNetwork(network: string): string {
  return network?.trim().toUpperCase() === 'PUBLIC'
    ? NETWORK_PASSPHRASES.PUBLIC
    : NETWORK_PASSPHRASES.TESTNET;
}

export enum AnchorErrorCode {
  INVOICE_NOT_PAID = 'INVOICE_NOT_PAID',
  ALREADY_ANCHORED = 'ALREADY_ANCHORED',
  DIGEST_MISMATCH = 'DIGEST_MISMATCH',
  DIGEST_SCHEME_MISMATCH = 'DIGEST_SCHEME_MISMATCH',
  RECEIPT_DIGEST_UNAVAILABLE = 'RECEIPT_DIGEST_UNAVAILABLE',
  INVALID_TX_HASH = 'INVALID_TX_HASH',
  INVOICE_NOT_FOUND = 'INVOICE_NOT_FOUND',
  INVALID_RECEIPT_FIELDS = 'INVALID_RECEIPT_FIELDS',
  NOT_BATCH_ANCHORED = 'NOT_BATCH_ANCHORED',
  DUPLICATE_DIGEST = 'DUPLICATE_DIGEST',
  BATCH_TOO_LARGE = 'BATCH_TOO_LARGE',
  BATCH_INELIGIBLE = 'BATCH_INELIGIBLE',
}

export class AnchorError extends Error {
  constructor(public readonly code: AnchorErrorCode, message: string) {
    super(message);
    this.name = 'AnchorError';
  }
}

export type ReceiptDigestErrorCode =
  | 'MISSING_NETWORK_PASSPHRASE'
  | 'MISSING_PAYMENT_TX_HASH'
  | 'INVALID_PAYMENT_TX_HASH'
  | 'MISSING_LEDGER'
  | 'MISSING_SELLER'
  | 'MISSING_PAYER'
  | 'INVALID_AMOUNT_STROOPS'
  | 'MISSING_ASSET_CODE'
  | 'MISSING_ASSET_ISSUER'
  | 'UNEXPECTED_ASSET_ISSUER';

/**
 * Thrown when a receipt digest cannot be computed because an input that
 * used to be silently defaulted (ledger 0, empty payer, credit asset with
 * no issuer, …) is missing or invalid. Callers must surface this rather
 * than publishing a digest over invented values.
 */
export class ReceiptDigestError extends Error {
  constructor(
    public readonly code: ReceiptDigestErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ReceiptDigestError';
  }
}

/** The published digest: scheme identifier plus lowercase hex. */
export interface ReceiptDigest {
  scheme: typeof RECEIPT_DIGEST_SCHEME;
  hex: string;
}

/**
 * Exactly the inputs of the `quittance-receipt-v1` digest, published by
 * `toInvoiceDTO` as `receiptFields` so any client can recompute it.
 * `amountStroops` is a decimal string because stroops are an i64 and do
 * not always fit in a JSON number. `assetIssuer` is null for native XLM;
 * `memo`/`invoiceId` are null only when absent (an empty string is a
 * different, present value in the encoding).
 */
export interface ReceiptFields {
  networkPassphrase: string;
  /** Lowercase 64-char hex hash of the settling payment (see below). */
  paymentTxHash: string;
  /** Ledger sequence that closed the settling payment. */
  ledger: number;
  /**
   * Seller account in the digest. For a muxed (M…) seller this is the
   * base G… account, never the muxed address itself.
   */
  sellerPublicKey: string;
  /** True when `sellerPublicKey` is the base account of a muxed seller. */
  sellerIsBaseAccountForMuxedAddress: boolean;
  payerPublicKey: string;
  amountStroops: string;
  assetCode: string;
  assetIssuer: string | null;
  memo: string | null;
  invoiceId: string | null;
}

export interface CanonicalProofInvoice {
  id?: string;
  paymentTxHash?: string;
  paymentLedger?: number;
  /** Ledger sequence as stored on the invoice by `markAsPaid`. */
  ledger?: number;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  payerPublicKey?: string;
  amount: bigint | number | string;
  assetCode: string;
  assetIssuer?: string;
  memo?: string;
}

const MAX_I64_STROOPS = 9223372036854775807n;

function requireNonEmpty(
  value: string | null | undefined,
  code: ReceiptDigestErrorCode,
  message: string,
): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ReceiptDigestError(code, message);
  }
  return value;
}

/**
 * Validate receipt fields, rejecting every input that would otherwise be
 * silently defaulted. Returns the fields with the payment hash normalised
 * to lowercase (upper-case hashes produce the same digest).
 */
export function validateReceiptFields(fields: ReceiptFields): ReceiptFields {
  requireNonEmpty(
    fields.networkPassphrase,
    'MISSING_NETWORK_PASSPHRASE',
    'Receipt digest requires the network passphrase',
  );
  if (!fields.paymentTxHash) {
    throw new ReceiptDigestError(
      'MISSING_PAYMENT_TX_HASH',
      'Invoice has no payment transaction hash',
    );
  }
  if (!/^[0-9a-fA-F]{64}$/.test(fields.paymentTxHash)) {
    throw new ReceiptDigestError(
      'INVALID_PAYMENT_TX_HASH',
      'Invoice has no valid payment transaction hash',
    );
  }
  if (
    !Number.isInteger(fields.ledger) ||
    fields.ledger < 1 ||
    fields.ledger > 0xffffffff
  ) {
    throw new ReceiptDigestError(
      'MISSING_LEDGER',
      'Receipt digest requires the ledger sequence of the settling payment',
    );
  }
  requireNonEmpty(
    fields.sellerPublicKey,
    'MISSING_SELLER',
    'Receipt digest requires the seller public key',
  );
  requireNonEmpty(
    fields.payerPublicKey,
    'MISSING_PAYER',
    'Receipt digest requires the payer public key',
  );
  if (
    typeof fields.amountStroops !== 'string' ||
    !/^\d+$/.test(fields.amountStroops) ||
    BigInt(fields.amountStroops) > MAX_I64_STROOPS
  ) {
    throw new ReceiptDigestError(
      'INVALID_AMOUNT_STROOPS',
      'Receipt digest requires the amount in stroops as a non-negative i64 decimal string',
    );
  }
  const assetCode = requireNonEmpty(
    fields.assetCode,
    'MISSING_ASSET_CODE',
    'Receipt digest requires the asset code',
  );
  if (assetCode === 'XLM') {
    if (fields.assetIssuer !== null && fields.assetIssuer !== undefined && fields.assetIssuer !== '') {
      throw new ReceiptDigestError(
        'UNEXPECTED_ASSET_ISSUER',
        'Native XLM has no asset issuer in the receipt digest',
      );
    }
  } else if (!fields.assetIssuer || fields.assetIssuer.trim() === '') {
    throw new ReceiptDigestError(
      'MISSING_ASSET_ISSUER',
      `Receipt digest requires the issuer for credit asset ${assetCode}`,
    );
  }
  return {
    ...fields,
    paymentTxHash: fields.paymentTxHash.toLowerCase(),
    assetIssuer: assetCode === 'XLM' ? null : fields.assetIssuer,
    memo: fields.memo ?? null,
    invoiceId: fields.invoiceId ?? null,
  };
}

/**
 * Derive the receipt fields for a paid invoice.
 *
 * Multi-payment definition: the digest is over the *settling* payment —
 * the payment that brought the received amount to the invoice total (for
 * a single-payment invoice, that payment). Storage records that payment's
 * hash, payer and ledger in the invoice-level `paymentTxHash`,
 * `payerPublicKey` and `ledger` fields (`recordPayment` sets them from
 * the completing payment; `markAsPaid` from the only payment, and later
 * payments never replace them). The DTO lists every payment in
 * `payments` alongside these fields.
 */
export function buildReceiptFields(
  invoice: CanonicalProofInvoice,
  networkPassphrase: string = NETWORK_PASSPHRASE,
): ReceiptFields {
  const assetCode = invoice.assetCode || 'XLM';
  const sellerIsMuxed =
    Boolean(invoice.sellerMuxedAddress) ||
    (typeof invoice.sellerPublicKey === 'string' &&
      StrKey.isValidMed25519PublicKey(invoice.sellerPublicKey));
  const sellerPublicKey =
    typeof invoice.sellerPublicKey === 'string' &&
    StrKey.isValidMed25519PublicKey(invoice.sellerPublicKey)
      ? extractBaseAddress(invoice.sellerPublicKey)
      : invoice.sellerPublicKey;

  let amountStroops: string;
  try {
    amountStroops = normalizeStroops(invoice.amount).toString();
  } catch {
    throw new ReceiptDigestError(
      'INVALID_AMOUNT_STROOPS',
      'Receipt digest requires a valid invoice amount',
    );
  }

  return validateReceiptFields({
    networkPassphrase,
    paymentTxHash: invoice.paymentTxHash ?? '',
    ledger: invoice.paymentLedger ?? invoice.ledger ?? 0,
    sellerPublicKey,
    sellerIsBaseAccountForMuxedAddress: sellerIsMuxed,
    payerPublicKey: invoice.payerPublicKey ?? '',
    amountStroops,
    assetCode,
    assetIssuer: assetCode === 'XLM' ? null : (invoice.assetIssuer ?? null),
    memo: invoice.memo ?? null,
    invoiceId: invoice.id ?? null,
  });
}

function u32be(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value >>> 0, 0);
  return buffer;
}

function i64be(value: bigint): Buffer {
  const buffer = Buffer.alloc(8);
  let remaining = BigInt.asIntN(64, value);
  for (let index = 7; index >= 0; index -= 1) {
    buffer[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return buffer;
}

function field(tag: string, value: Buffer): Buffer {
  const tagBytes = Buffer.from(tag, 'utf8');
  return Buffer.concat([u32be(tagBytes.length), tagBytes, u32be(value.length), value]);
}

function optional(value: string | null | undefined): Buffer {
  if (value === undefined || value === null) {
    return Buffer.from([0x00]);
  }
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([Buffer.from([0x01]), u32be(bytes.length), bytes]);
}

/** Compute the `quittance-receipt-v1` hex digest from validated fields. */
export function computeReceiptDigestHex(fields: ReceiptFields): string {
  const valid = validateReceiptFields(fields);
  const domainBytes = Buffer.from(RECEIPT_DOMAIN, 'utf8');

  const preimage = Buffer.concat([
    u32be(domainBytes.length),
    domainBytes,
    u32be(RECEIPT_VERSION),
    field('network', Buffer.from(valid.networkPassphrase, 'utf8')),
    field('tx_hash', Buffer.from(valid.paymentTxHash, 'hex')),
    field('ledger', u32be(valid.ledger)),
    field('seller', Buffer.from(valid.sellerPublicKey, 'utf8')),
    field('payer', Buffer.from(valid.payerPublicKey, 'utf8')),
    field('amount', i64be(BigInt(valid.amountStroops))),
    field('asset_code', Buffer.from(valid.assetCode, 'utf8')),
    field('asset_issuer', optional(valid.assetIssuer)),
    field('memo', optional(valid.memo)),
    field('invoice_id', optional(valid.invoiceId)),
  ]);

  return createHash('sha256').update(preimage).digest('hex');
}

/**
 * Build the published receipt digest and its fields for a paid invoice.
 * Throws `ReceiptDigestError` when an input is missing — an invoice paid
 * through simulation (no valid payment hash) therefore has no digest.
 */
export function buildReceiptDigest(
  invoice: CanonicalProofInvoice,
  networkPassphrase: string = NETWORK_PASSPHRASE,
): { digest: ReceiptDigest; fields: ReceiptFields } {
  const fields = buildReceiptFields(invoice, networkPassphrase);
  return {
    digest: { scheme: RECEIPT_DIGEST_SCHEME, hex: computeReceiptDigestHex(fields) },
    fields,
  };
}

/** Compute the domain-separated SHA-256 digest for a paid invoice. */
export function computeCanonicalDigest(
  invoice: CanonicalProofInvoice,
  networkPassphrase: string = NETWORK_PASSPHRASE,
): string {
  return buildReceiptDigest(invoice, networkPassphrase).digest.hex;
}

/** Maximum bytes for every free-form receipt field (matches `MAX_FIELD_LEN`). */
export const MAX_RECEIPT_FIELD_BYTES = 256;
/** Maximum bytes for the invoice id (matches `MAX_INVOICE_ID_LEN`). */
export const MAX_INVOICE_ID_BYTES = 128;

/**
 * Size limits the contract's `anchor_receipt` applies to submitted fields.
 * Returns a human-readable problem, or `undefined` when the fields fit.
 */
export function receiptFieldSizeProblem(fields: ReceiptFields): string | undefined {
  const bounded: Array<[string, string | null | undefined, number]> = [
    ['networkPassphrase', fields.networkPassphrase, MAX_RECEIPT_FIELD_BYTES],
    ['sellerPublicKey', fields.sellerPublicKey, MAX_RECEIPT_FIELD_BYTES],
    ['payerPublicKey', fields.payerPublicKey, MAX_RECEIPT_FIELD_BYTES],
    ['assetCode', fields.assetCode, MAX_RECEIPT_FIELD_BYTES],
    ['assetIssuer', fields.assetIssuer, MAX_RECEIPT_FIELD_BYTES],
    ['memo', fields.memo, MAX_RECEIPT_FIELD_BYTES],
    ['invoiceId', fields.invoiceId, MAX_INVOICE_ID_BYTES],
  ];
  for (const [name, value, limit] of bounded) {
    if (value === undefined || value === null) continue;
    if (Buffer.byteLength(value, 'utf8') > limit) return `${name} exceeds ${limit} bytes`;
  }
  return undefined;
}

/**
 * Receipt fields of a paid invoice for on-chain recomputation
 * (`anchor_receipt`). These are the published receipt fields from
 * `buildReceiptFields`, so a missing ledger or payer is rejected, never
 * defaulted, and the digest is the one `computeReceiptDigestHex` publishes.
 */
export function receiptFieldsFromInvoice(
  invoice: CanonicalProofInvoice,
  networkPassphrase: string = NETWORK_PASSPHRASE,
): ReceiptFields {
  const fields = buildReceiptFields(invoice, networkPassphrase);
  const problem = receiptFieldSizeProblem(fields);
  if (problem) throw new AnchorError(AnchorErrorCode.INVALID_RECEIPT_FIELDS, problem);
  return fields;
}

/** True when a submitted digest is exactly the invoice's canonical digest. */
export function canonicalDigestMatches(
  invoice: CanonicalProofInvoice,
  digest: string,
): boolean {
  if (typeof digest !== 'string' || !new RegExp(`^[0-9a-fA-F]{${DIGEST_HEX_LENGTH}}$`).test(digest)) {
    return false;
  }
  try {
    return computeCanonicalDigest(invoice).toLowerCase() === digest.trim().toLowerCase();
  } catch {
    return false;
  }
}

/** Configured Soroban contract id the seller calls to write the anchor. */
export function getAnchorContractId(): string | undefined {
  return getConfig().anchorContractId;
}
