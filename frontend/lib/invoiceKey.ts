/**
 * Frontend mirror of contracts/invoice_key and backend/src/utils/invoice-key.ts.
 *
 * Preimage layout MUST stay byte-identical to the Rust crate:
 *   u32_be(len(DOMAIN)) || DOMAIN ||
 *   u32_be(len(network_id)) || network_id ||
 *   u32_be(len(invoice_id)) || invoice_id
 */
import { Buffer } from 'buffer';
import { hash } from '@stellar/stellar-sdk';

/** Canonical domain separator shared with contracts/invoice_key. */
export const INVOICE_KEY_DOMAIN = 'Quittance/InvoiceKey/v1';

/** Canonical Stellar network passphrases used as network ids. */
export const INVOICE_KEY_NETWORK_IDS = {
  TESTNET: 'Test SDF Network ; September 2015',
  PUBLIC: 'Public Global Stellar Network ; September 2015',
} as const;

export type InvoiceKeyNetwork = keyof typeof INVOICE_KEY_NETWORK_IDS;

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function u32be(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, false);
  return bytes;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function lengthPrefixed(value: string): Uint8Array {
  const bytes = utf8(value);
  return concat([u32be(bytes.length), bytes]);
}

/** Build the canonical invoice key preimage bytes. */
export function invoiceKeyPreimage(networkId: string, invoiceId: string): Uint8Array {
  return concat([
    lengthPrefixed(INVOICE_KEY_DOMAIN),
    lengthPrefixed(networkId),
    lengthPrefixed(invoiceId),
  ]);
}

/**
 * Derive the 32-byte invoice key as lowercase hex.
 *
 * `networkId` is the canonical Stellar network passphrase. The invoice id is
 * hashed as exact UTF-8 bytes: no case folding or UUID parsing.
 */
export function deriveInvoiceKey(networkId: string, invoiceId: string): string {
  return hash(Buffer.from(invoiceKeyPreimage(networkId, invoiceId))).toString('hex');
}

/** Derive the key for a network label (TESTNET or PUBLIC). */
export function invoiceKeyForNetwork(
  network: InvoiceKeyNetwork,
  invoiceId: string,
): string {
  return deriveInvoiceKey(INVOICE_KEY_NETWORK_IDS[network], invoiceId);
}

/** Resolve the configured frontend network label. */
export function configuredInvoiceKeyNetwork(): InvoiceKeyNetwork {
  return (process.env.NEXT_PUBLIC_STELLAR_NETWORK || 'TESTNET')
    .trim()
    .toUpperCase() === 'PUBLIC'
    ? 'PUBLIC'
    : 'TESTNET';
}

/** Derive the key for the configured frontend network. */
export function configuredInvoiceKey(invoiceId: string): string {
  return invoiceKeyForNetwork(configuredInvoiceKeyNetwork(), invoiceId);
}
