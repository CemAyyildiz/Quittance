import { createHash } from 'crypto';
import { getConfig } from '../config/env';

/** Canonical domain separator shared with contracts/invoice_key. */
export const INVOICE_KEY_DOMAIN = 'Quittance/InvoiceKey/v1';

/** Canonical Stellar network passphrases used as network ids. */
export const INVOICE_KEY_NETWORKS = {
  TESTNET: 'Test SDF Network ; September 2015',
  PUBLIC: 'Public Global Stellar Network ; September 2015',
} as const;

export type InvoiceKeyNetwork = keyof typeof INVOICE_KEY_NETWORKS;

/** Resolve a network label (TESTNET / PUBLIC) like the DTO does. */
export function resolveInvoiceKeyNetwork(network?: string | null): InvoiceKeyNetwork {
  return (network || getConfig().stellarNetwork)?.trim().toUpperCase() === 'PUBLIC'
    ? 'PUBLIC'
    : 'TESTNET';
}

function u32be(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value >>> 0, 0);
  return buffer;
}

function lengthPrefixed(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([u32be(bytes.length), bytes]);
}

/**
 * Canonical invoice key preimage:
 *   u32_be(len(DOMAIN)) || DOMAIN ||
 *   u32_be(len(network_id)) || network_id ||
 *   u32_be(len(invoice_id)) || invoice_id
 */
export function invoiceKeyPreimage(networkId: string, invoiceId: string): Buffer {
  return Buffer.concat([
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
  return createHash('sha256')
    .update(invoiceKeyPreimage(networkId, invoiceId))
    .digest('hex');
}

/** Derive the key for a DTO network label (TESTNET or PUBLIC). */
export function invoiceKeyForNetwork(
  network: InvoiceKeyNetwork,
  invoiceId: string,
): string {
  return deriveInvoiceKey(INVOICE_KEY_NETWORKS[network], invoiceId);
}

/** Derive the key for the configured backend network. */
export function configuredInvoiceKey(invoiceId: string): string {
  return invoiceKeyForNetwork(resolveInvoiceKeyNetwork(), invoiceId);
}
