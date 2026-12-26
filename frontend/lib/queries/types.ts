/**
 * Typed shapes for invoice server data (#1265).
 *
 * Every server shape comes from the generated API client
 * (`frontend/lib/generated/api-types.ts`, generated from the backend
 * route definitions) — nothing here mirrors the DTO by hand. This module
 * only re-exports those types under the names the query hooks use, plus
 * the two cache-side wrappers (list params/page) derived from the
 * generated operation types, so pages never see `any`.
 */

import type * as Api from '../generated/api-types';

export type InvoiceStatus = Api.InvoiceStatus;
export type InvoiceLineItem = Api.LineItem;
export type InvoicePayment = Api.InvoicePayment;

/**
 * The generated `Invoice`, plus the fields the invoice DTO returns that
 * the OpenAPI schema does not declare yet: the anchor transaction hash
 * and the owner-only payer contact fields. Drop this extension once the
 * schema (and therefore the generated client) carries them.
 */
export type Invoice = Api.Invoice & {
  anchoringTxHash?: string;
  /** Private contact field: only present for the owning seller. */
  payerName?: string;
  /** Private contact field: only present for the owning seller. */
  payerEmail?: string;
};

/**
 * List filters for `useInvoiceList`: the generated list query with
 * numeric pagination accepted for convenience (sent as-is; the API
 * clamps), minus `sellerPublicKey`, which the hook supplies from the
 * account scope so a caller cannot list under another seller's key.
 */
export type InvoiceListParams = Partial<
  Omit<Api.ListInvoicesQuery, 'limit' | 'offset' | 'sellerPublicKey'>
> & {
  limit?: number;
  offset?: number;
};

/** One cached list page: generated list response, unwrapped. */
export interface InvoiceListPage {
  invoices: Invoice[];
  nextCursor?: string;
  /** Mock-only; the real cursor pagination does not report a total. */
  total?: number;
  limit?: number;
}

/** `GET /api/invoices/stats` returns `data: [stats]` (one row per seller). */
export type InvoiceStats = Api.InvoiceStats;

export type PaymentInfo = Api.PaymentInfo;

export type InvoiceHistoryEntry = Api.StatusHistoryEntry;
export type InvoiceHistoryStatus = Api.StatusHistoryEntry['status'];

export type DuplicateInvoiceResult = Api.DuplicateInvoiceResult;
export type CreateInvoiceResult = Api.CreateInvoiceResult;

/** HTTP status carried by an axios-style error, when there is one. */
export function errorStatus(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return typeof status === 'number' ? status : undefined;
}

export function isNotFoundError(error: unknown): boolean {
  return errorStatus(error) === 404;
}
