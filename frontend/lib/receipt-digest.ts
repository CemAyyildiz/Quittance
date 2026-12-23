/**
 * The single Quittance receipt digest, scheme `quittance-receipt-v1`
 * (issue #1263) — frontend mirror of backend/src/utils/canonical-proof.ts
 * and contracts/quittance_receipt_hash. The byte layout is documented in
 * docs/PROOF_FIELDS.md and pinned by fixtures/receipt-digest.json, which
 * the backend tests, this module's tests and the Rust crate all consume.
 *
 * The API publishes `receiptDigest` ({ scheme, hex }) plus `receiptFields`
 * (exactly the inputs below) on the invoice DTO; a client can recompute
 * the digest from those fields with `computeReceiptDigestHex` and check
 * it against the value anchoring writes on chain.
 */

export const RECEIPT_DIGEST_SCHEME = 'quittance-receipt-v1' as const;

const RECEIPT_DOMAIN = 'Quittance/ReceiptHash/v1/STELLAR';
const RECEIPT_VERSION = 1;

export interface ReceiptDigest {
  scheme: typeof RECEIPT_DIGEST_SCHEME;
  hex: string;
}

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
  if (!/^[0-9a-fA-F]{64}$/.test(fields.paymentTxHash ?? '')) {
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

const encoder = new TextEncoder();

function u32be(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, false);
  return bytes;
}

function i64be(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigInt64(0, value, false);
  return bytes;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function field(tag: string, value: Uint8Array): Uint8Array[] {
  const tagBytes = encoder.encode(tag);
  return [u32be(tagBytes.length), tagBytes, u32be(value.length), value];
}

function optional(value: string | null): Uint8Array {
  if (value === null) return new Uint8Array([0x00]);
  const bytes = encoder.encode(value);
  const out = new Uint8Array(1 + 4 + bytes.length);
  out[0] = 0x01;
  out.set(u32be(bytes.length), 1);
  out.set(bytes, 5);
  return out;
}

/** The exact SHA-256 preimage of the `quittance-receipt-v1` digest. */
export function buildReceiptDigestPreimage(fields: ReceiptFields): Uint8Array {
  const valid = validateReceiptFields(fields);
  const domainBytes = encoder.encode(RECEIPT_DOMAIN);
  const parts: Uint8Array[] = [
    u32be(domainBytes.length),
    domainBytes,
    u32be(RECEIPT_VERSION),
    ...field('network', encoder.encode(valid.networkPassphrase)),
    ...field('tx_hash', hexToBytes(valid.paymentTxHash)),
    ...field('ledger', u32be(valid.ledger)),
    ...field('seller', encoder.encode(valid.sellerPublicKey)),
    ...field('payer', encoder.encode(valid.payerPublicKey)),
    ...field('amount', i64be(BigInt(valid.amountStroops))),
    ...field('asset_code', encoder.encode(valid.assetCode)),
    ...field('asset_issuer', optional(valid.assetIssuer)),
    ...field('memo', optional(valid.memo)),
    ...field('invoice_id', optional(valid.invoiceId)),
  ];
  const preimage = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    preimage.set(part, offset);
    offset += part.length;
  }
  return preimage;
}

/** Recompute the `quittance-receipt-v1` hex digest from its fields. */
export async function computeReceiptDigestHex(fields: ReceiptFields): Promise<string> {
  const preimage = buildReceiptDigestPreimage(fields);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', preimage as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
