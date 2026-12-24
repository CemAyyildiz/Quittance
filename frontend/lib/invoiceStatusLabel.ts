/**
 * invoiceStatusLabel — Map invoice status codes to English UI labels.
 *
 * This is a pure, additive helper that returns a human-readable label
 * for each invoice status. It handles the four canonical statuses:
 * `'PENDING'`, `'PAID'`, `'EXPIRED'`, `'CANCELLED'`, and `'UNCOLLECTIBLE'` (also accepts US spelling `'CANCELED'`). Unknown
 * inputs return the fallback label `'Unknown'`.
 *
 * The input is normalised by trimming whitespace and lower-casing so
 * that callers can pass statuses in any casing the backend may return
 * (e.g. `"PENDING"`, `"paid"`, `" Expired "`).
 *
 * This module is intentionally not wired into hot paths (pay page,
 * export, PaymentReceipt, etc.). Callers opt in by importing the
 * function and rendering the returned label however they like.
 */

import { formatMessage, type Locale } from './i18n/format';
import type { MessageDescriptor, MessageKey } from './i18n/en';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The canonical invoice statuses used across the backend and frontend. */
export type InvoiceStatus = 'PENDING' | 'PAID' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'CLAIMABLE' | 'EXPIRED' | 'CANCELLED';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Lookup map — lower-cased status → English label. */
const STATUS_LABELS: Readonly<Record<string, string>> = {
  pending: 'Pending',
  paid: 'Paid',
  refunded: 'Refunded',
  partially_refunded: 'Partially refunded',
  claimable: 'Funds waiting',
  expired: 'Expired',
  cancelled: 'Cancelled',
  uncollectible: 'Uncollectible',
  // US spelling variant sometimes seen in JSON payloads
  canceled: 'Cancelled',
};

/** Fallback label returned for any unrecognised or invalid input. */
const FALLBACK_KEY: MessageKey = 'status.unknown';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Map any invoice status code to an English UI label.
 *
 * Accepts case-insensitive strings, with surrounding whitespace
 * tolerated. Non-string inputs and codes not in the known set
 * return `'Unknown'`.
 *
 * @param status - The invoice status code (e.g. `"PENDING"`, `"paid"`).
 * @returns A human-readable label (e.g. `"Pending"`, `"Paid"`).
 *
 * @example
 * invoiceStatusLabel('PENDING')   // "Pending"
 * invoiceStatusLabel('paid')      // "Paid"
 * invoiceStatusLabel(' EXPIRED ') // "Expired"
 * invoiceStatusLabel('CANCELLED') // "Cancelled"
 * invoiceStatusLabel('UNKNOWN')   // "Unknown"
 * invoiceStatusLabel('')          // "Unknown"
 * invoiceStatusLabel(null)        // "Unknown"
 */
export function invoiceStatusDescriptor(status: unknown): MessageDescriptor {
  if (typeof status !== 'string') return { key: FALLBACK_KEY };
  return { key: STATUS_KEYS[status.trim().toLowerCase()] ?? FALLBACK_KEY };
}

export function invoiceStatusLabel(status: unknown, locale: Locale = 'en'): string {
  return formatMessage(invoiceStatusDescriptor(status).key, {}, locale);
}

/**
 * Type-safe variant that restricts the input to the canonical
 * `InvoiceStatus` union. Useful when the caller already holds a
 * typed value and wants compile-time safety.
 *
 * @param status - A known `InvoiceStatus` literal.
 * @returns The corresponding English label.
 *
 * @example
 * invoiceStatusLabelSafe('PENDING') // "Pending"
 * // invoiceStatusLabelSafe('INVALID') // TypeScript error
 */
export function invoiceStatusLabelSafe(status: InvoiceStatus, locale: Locale = 'en'): string {
  return formatMessage(STATUS_KEYS[status.toLowerCase()]!, {}, locale);
}


/**
 * Returns true when `status` maps to a known invoice label
 * (including the US spelling alias `canceled`).
 */
export function isKnownInvoiceStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  const normalized = status.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(STATUS_KEYS, normalized);
}

export default invoiceStatusLabel;
