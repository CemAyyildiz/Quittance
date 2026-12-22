/**
 * Typed shapes for invoice server data (#1265).
 *
 * There is no generated API client in this repo (the issue assumed one), so
 * these types mirror the backend DTO (`backend/src/utils/invoice-dto.ts`,
 * `InvoiceDTO`) and the route payloads in `backend/src/server-mvp.ts` by
 * hand. The query hooks in `invoice-queries.ts` unwrap the
 * `{ success, data }` envelope into these types, so pages never see `any`.
 */

export type InvoiceStatus =
  'PENDING' | 'PAID' | 'REFUNDED' | 'EXPIRED' | 'CANCELLED' | 'UNCOLLECTIBLE';

export interface InvoiceLineItem {
  label: string;
  quantity: number;
  unitPrice: number;
}

export interface InvoicePayment {
  txHash: string;
  amount: string;
  payerPublicKey: string;
  ledger: number;
  paidAt: string;
}

/** The single receipt digest (#1263): scheme `quittance-receipt-v1`. */
export interface ReceiptDigest {
  scheme: string;
  hex: string;
}

export interface ReceiptFields {
  networkPassphrase: string;
  paymentTxHash: string;
  ledger: number;
  sellerPublicKey: string;
  sellerIsBaseAccountForMuxedAddress: boolean;
  payerPublicKey: string;
  amountStroops: string;
  assetCode: string;
  assetIssuer: string | null;
  memo: string | null;
  invoiceId: string | null;
}

export interface Invoice {
  id: string;
  network?: 'TESTNET' | 'PUBLIC';
  invoiceNumber?: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  sellerName?: string;
  /** Private contact field: only present for the owning seller. */
  sellerEmail?: string;
  amount: number;
  lineItems?: InvoiceLineItem[];
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  description?: string;
  customerName?: string;
  /** Private contact field: only present for the owning seller. */
  customerEmail?: string;
  status: InvoiceStatus;
  paymentTxHash?: string;
  payerPublicKey?: string;
  /** Private contact fields: only present for the owning seller. */
  payerName?: string;
  payerEmail?: string;
  ledger?: number;
  createdAt: string;
  paidAt?: string;
  refundTxHash?: string;
  refundedAt?: string;
  refundLedger?: number;
  expiresAt: string;
  originalExpiresAt?: string;
  expiryExtended?: boolean;
  payments?: InvoicePayment[];
  receivedAmount?: string;
  remainingAmount?: string;
  anchoringTxHash?: string;
  receiptDigest?: ReceiptDigest;
  receiptFields?: ReceiptFields;
  /** @deprecated Legacy digest kept for one release (#1263). */
  deprecatedLegacyProofDigest?: string;
  /** @deprecated Canonical string of the legacy digest (#1263). */
  deprecatedLegacyProofCanonical?: string;
}

export interface InvoiceListParams {
  status?: string;
  assetCode?: string;
  createdFrom?: string;
  createdTo?: string;
  limit?: number;
  offset?: number;
  cursor?: string;
  search?: string;
}

export interface InvoiceListPage {
  invoices: Invoice[];
  nextCursor?: string;
  total?: number;
  limit?: number;
}

/** `GET /api/invoices/stats` returns `data: [stats]` (one row per seller). */
export interface InvoiceStats {
  total_invoices: number;
  paid_invoices: number;
  pending_invoices: number;
  expired_invoices: number;
  uncollectible_invoices?: number;
  total_revenue: number;
  asset_code?: string;
}

export interface PaymentInfo {
  paymentUrl: string;
  qrCode?: string;
  stellarQrCode?: string;
  stellarPaymentUri?: string;
  invoice?: Invoice;
}

export type InvoiceHistoryStatus =
  | 'CREATED'
  | 'EXTENDED'
  | 'VOIDED'
  | 'PARTIALLY_PAID'
  | 'PAID'
  | 'REFUNDED'
  | 'EXPIRED'
  | (string & {});

export interface InvoiceHistoryEntry {
  status: InvoiceHistoryStatus;
  at: string;
  txHash?: string;
}

export interface DuplicateInvoiceResult {
  invoice: Invoice;
  paymentUrl?: string;
  stellarPaymentUri?: string;
}

export interface CreateInvoiceResult extends DuplicateInvoiceResult {
  qrCode?: string;
  stellarQrCode?: string;
}

/** One created invoice from a batch, in input order (#1266). */
export interface BatchCreatedInvoice {
  invoice: Invoice;
  paymentUrl: string;
  stellarPaymentUri?: string;
}

export interface BatchCreateResult {
  count: number;
  invoices: BatchCreatedInvoice[];
}

/** Per-row field errors from a rejected batch (`rowErrors` in the body). */
export interface BatchRowError {
  index: number;
  fields: Record<string, string[]>;
}

export interface ProofDigestResult {
  invoiceId: string;
  receiptDigest?: ReceiptDigest;
  scheme?: string;
  digest?: string;
  contractId?: string | null;
}

export interface AnchorPrepareResult {
  invoiceId: string;
  digest?: string;
  scheme?: string;
  contractId?: string | null;
}

/** The `{ success, data }` envelope every invoice route returns. */
export interface ApiEnvelope<T> {
  success: boolean;
  data: T;
  pagination?: {
    limit?: number;
    nextCursor?: string;
    total?: number;
  };
}

/** HTTP status carried by an axios-style error, when there is one. */
export function errorStatus(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return typeof status === 'number' ? status : undefined;
}

export function isNotFoundError(error: unknown): boolean {
  return errorStatus(error) === 404;
}
