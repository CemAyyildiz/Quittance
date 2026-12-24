/**
 * TypeScript mirror of contracts/quittance_receipt_hash's canonical digest.
 *
 * The byte layout here MUST stay identical to `src/encoding.rs` in that crate
 * (domain block, then version, then tagged length-prefixed fields). The same
 * digest is what the seller writes on chain and what the API recomputes before
 * a proof is anchored, so one byte of drift would make every anchor fail.
 */
import { createHash } from 'crypto';

import { NETWORK_PASSPHRASE } from '../config/stellar';
import { getConfig } from '../config/env';
import { amountToStroops } from './amount-compare';

export const RECEIPT_DOMAIN = 'Quittance/ReceiptHash/v1/STELLAR';
export const RECEIPT_VERSION = 1;
export const DIGEST_HEX_LENGTH = 64;

export enum AnchorErrorCode {
  INVOICE_NOT_PAID = 'INVOICE_NOT_PAID',
  ALREADY_ANCHORED = 'ALREADY_ANCHORED',
  DIGEST_MISMATCH = 'DIGEST_MISMATCH',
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

export interface CanonicalProofInvoice {
  id?: string;
  paymentTxHash?: string;
  paymentLedger?: number;
  /** Ledger sequence as stored on the invoice by `markAsPaid`. */
  ledger?: number;
  sellerPublicKey: string;
  payerPublicKey?: string;
  amount: number | string;
  assetCode: string;
  assetIssuer?: string;
  memo?: string;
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

/** Compute the domain-separated SHA-256 digest for a paid invoice. */
export function computeCanonicalDigest(invoice: CanonicalProofInvoice): string {
  if (!invoice.paymentTxHash || !/^[0-9a-fA-F]{64}$/.test(invoice.paymentTxHash)) {
    throw new Error('Invoice has no valid payment transaction hash');
  }

  const domainBytes = Buffer.from(RECEIPT_DOMAIN, 'utf8');
  const txHashBytes = Buffer.from(invoice.paymentTxHash, 'hex');
  const amountStroops = amountToStroops(invoice.amount);
  const assetCode = invoice.assetCode || 'XLM';

  const preimage = Buffer.concat([
    u32be(domainBytes.length),
    domainBytes,
    u32be(RECEIPT_VERSION),
    field('network', Buffer.from(NETWORK_PASSPHRASE, 'utf8')),
    field('tx_hash', txHashBytes),
    field('ledger', u32be(invoice.paymentLedger ?? invoice.ledger ?? 0)),
    field('seller', Buffer.from(invoice.sellerPublicKey ?? '', 'utf8')),
    field('payer', Buffer.from(invoice.payerPublicKey ?? '', 'utf8')),
    field('amount', i64be(amountStroops)),
    field('asset_code', Buffer.from(assetCode, 'utf8')),
    field('asset_issuer', optional(assetCode === 'XLM' ? undefined : invoice.assetIssuer)),
    field('memo', optional(invoice.memo)),
    field('invoice_id', optional(invoice.id)),
  ]);

  return createHash('sha256').update(preimage).digest('hex');
}

/** Maximum bytes for every free-form receipt field (matches `MAX_FIELD_LEN`). */
export const MAX_RECEIPT_FIELD_BYTES = 256;
/** Maximum bytes for the invoice id (matches `MAX_INVOICE_ID_LEN`). */
export const MAX_INVOICE_ID_BYTES = 128;

/**
 * Receipt fields submitted for on-chain recomputation.
 *
 * This is the TypeScript mirror of `ReceiptProofFields` in
 * `contracts/quittance_receipt_hash/src/anchor.rs`. Optional values are
 * `null`/`undefined` when absent; an empty string is a present empty value and
 * encodes differently.
 */
export interface ReceiptProofFieldsInput {
  networkPassphrase: string;
  txHash: string;
  ledger: number;
  seller: string;
  payer: string;
  /** Signed 64-bit amount in stroops, decimal string or bigint. */
  amountStroops: string | bigint;
  assetCode: string;
  assetIssuer?: string | null;
  memo?: string | null;
  invoiceId?: string | null;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** Return a human-readable problem, or `undefined` when the fields are valid. */
export function validateReceiptFields(fields: ReceiptProofFieldsInput): string | undefined {
  const bounded: Array<[string, string | null | undefined, number]> = [
    ['networkPassphrase', fields.networkPassphrase, MAX_RECEIPT_FIELD_BYTES],
    ['seller', fields.seller, MAX_RECEIPT_FIELD_BYTES],
    ['payer', fields.payer, MAX_RECEIPT_FIELD_BYTES],
    ['assetCode', fields.assetCode, MAX_RECEIPT_FIELD_BYTES],
    ['assetIssuer', fields.assetIssuer, MAX_RECEIPT_FIELD_BYTES],
    ['memo', fields.memo, MAX_RECEIPT_FIELD_BYTES],
    ['invoiceId', fields.invoiceId, MAX_INVOICE_ID_BYTES],
  ];
  for (const [name, value, limit] of bounded) {
    if (value === undefined || value === null) continue;
    if (byteLength(value) > limit) return `${name} exceeds ${limit} bytes`;
  }
  if (!/^[0-9a-fA-F]{64}$/.test(fields.txHash ?? '')) return 'txHash must be 32 bytes of hexadecimal';
  if (!Number.isInteger(fields.ledger) || fields.ledger < 0 || fields.ledger > 0xffff_ffff) {
    return 'ledger must be an unsigned 32-bit integer';
  }
  try {
    const amount = BigInt(fields.amountStroops);
    if (amount < -(2n ** 63n) || amount > 2n ** 63n - 1n) {
      return 'amountStroops must fit in a signed 64-bit integer';
    }
  } catch {
    return 'amountStroops must be an integer';
  }
  return undefined;
}

/** Canonical preimage for receipt fields; shared by the digest and tests. */
export function receiptPreimage(fields: ReceiptProofFieldsInput): Buffer {
  const domainBytes = Buffer.from(RECEIPT_DOMAIN, 'utf8');
  return Buffer.concat([
    u32be(domainBytes.length),
    domainBytes,
    u32be(RECEIPT_VERSION),
    field('network', Buffer.from(fields.networkPassphrase, 'utf8')),
    field('tx_hash', Buffer.from(fields.txHash, 'hex')),
    field('ledger', u32be(fields.ledger)),
    field('seller', Buffer.from(fields.seller, 'utf8')),
    field('payer', Buffer.from(fields.payer, 'utf8')),
    field('amount', i64be(BigInt(fields.amountStroops))),
    field('asset_code', Buffer.from(fields.assetCode, 'utf8')),
    field('asset_issuer', optional(fields.assetIssuer)),
    field('memo', optional(fields.memo)),
    field('invoice_id', optional(fields.invoiceId)),
  ]);
}

/** Recompute the on-chain receipt digest from submitted fields. */
export function computeReceiptDigest(fields: ReceiptProofFieldsInput): string {
  const problem = validateReceiptFields(fields);
  if (problem) throw new AnchorError(AnchorErrorCode.INVALID_RECEIPT_FIELDS, problem);
  return createHash('sha256').update(receiptPreimage(fields)).digest('hex');
}

/** Build receipt fields from a stored paid invoice. */
export function receiptFieldsFromInvoice(invoice: CanonicalProofInvoice): ReceiptProofFieldsInput {
  if (!invoice.paymentTxHash || !/^[0-9a-fA-F]{64}$/.test(invoice.paymentTxHash)) {
    throw new Error('Invoice has no valid payment transaction hash');
  }
  return {
    networkPassphrase: NETWORK_PASSPHRASE,
    txHash: invoice.paymentTxHash,
    ledger: invoice.paymentLedger ?? invoice.ledger ?? 0,
    seller: invoice.sellerPublicKey ?? '',
    payer: invoice.payerPublicKey ?? '',
    amountStroops: amountToStroops(invoice.amount).toString(),
    assetCode: invoice.assetCode || 'XLM',
    assetIssuer: invoice.assetIssuer ?? null,
    memo: invoice.memo ?? null,
    invoiceId: invoice.id ?? null,
  };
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
