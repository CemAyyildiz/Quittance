/**
 * Every invoice query key, in one module (#1265).
 *
 * Key layout: `[kind, accountScope, ...rest]`.
 *
 * `accountScope` is the connected wallet address the data was fetched for
 * (the seller on seller-scoped queries; the viewer on the public pay page,
 * where the seller is not known until the invoice loads), or `'public'`
 * when no wallet is connected. Including it means one account's cached
 * invoice — including private contact fields fetched as the owning
 * seller — can never be served under another account's key, even before
 * the account-change cache clear (#1264) runs.
 *
 * List pagination and filters are part of the key, so returning to a
 * previously viewed page/filter renders instantly from cache and
 * revalidates in the background.
 */

import type { InvoiceListParams } from './types';

export type QueryKey = readonly unknown[];

/** Scope for data fetched with no wallet connected. */
export const PUBLIC_SCOPE = 'public';

export function accountScope(address: string | null | undefined): string {
  return address ? address : PUBLIC_SCOPE;
}

export const invoiceKeys = {
  all: ['invoices'] as const,

  detail: (scope: string, id: string) => ['invoice', scope, id] as const,

  list: (scope: string, params: InvoiceListParams) =>
    ['invoice-list', scope, normalizeListParams(params)] as const,

  stats: (scope: string) => ['invoice-stats', scope] as const,

  paymentInfo: (scope: string, id: string) => ['payment-info', scope, id] as const,

  history: (scope: string, id: string) => ['invoice-history', scope, id] as const,
};

/** Drop undefined/empty filter values so equivalent filters share a key. */
function normalizeListParams(params: InvoiceListParams): Record<string, string | number> {
  const normalized: Record<string, string | number> = {};
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      normalized[name] = value as string | number;
    }
  }
  return normalized;
}

/* ── Key predicates, used for exactly-scoped invalidation ─────────────── */

function kindOf(key: QueryKey): unknown {
  return key[0];
}

function scopeOf(key: QueryKey): unknown {
  return key[1];
}

/** Detail entries for one invoice, under every account scope. */
export function isInvoiceDetailKey(key: QueryKey, id: string): boolean {
  return kindOf(key) === 'invoice' && key[2] === id;
}

export function isPaymentInfoKey(key: QueryKey, id: string): boolean {
  return kindOf(key) === 'payment-info' && key[2] === id;
}

export function isInvoiceHistoryKey(key: QueryKey, id: string): boolean {
  return kindOf(key) === 'invoice-history' && key[2] === id;
}

/** Every list page/filter cached for one seller. */
export function isInvoiceListKey(key: QueryKey, scope: string): boolean {
  return kindOf(key) === 'invoice-list' && scopeOf(key) === scope;
}

export function isInvoiceStatsKey(key: QueryKey, scope: string): boolean {
  return kindOf(key) === 'invoice-stats' && scopeOf(key) === scope;
}
