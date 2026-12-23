/**
 * The client surface shared by lib/api.ts (real backend) and lib/mock-api.ts
 * (local demo). Every request and response type comes from
 * lib/generated/api-types.ts, which is generated from the backend's route
 * definitions, so neither implementation can drift from the server contract
 * without failing `tsc`.
 */
import type * as Api from './generated/api-types';

export type {
  CreateInvoiceResult,
  ErrorEnvelope,
  Invoice,
  InvoiceStats,
  InvoiceStatus,
  PaymentInfo,
  StatusHistoryEntry,
} from './generated/api-types';

/**
 * Body accepted by `invoiceApi.create`. `acknowledgeNoTrustline` is a
 * client-side flag the server ignores (it strips unknown fields).
 */
export type CreateInvoiceInput = Api.CreateInvoiceBody & { acknowledgeNoTrustline?: boolean };

/** Query for `invoiceApi.getAll`; numbers are accepted for convenience and sent as strings. */
export type ListInvoicesParams = Partial<Omit<Api.ListInvoicesQuery, 'limit' | 'offset'>> & {
  limit?: number;
  offset?: number;
};

export interface InvoiceApi {
  create(data: CreateInvoiceInput, options?: { idempotencyKey?: string }): Promise<Api.CreateInvoiceResponse>;
  /** Atomic batch create (#1266): every row or none, in input order. */
  createBatch(
    sellerPublicKey: string,
    invoices: CreateInvoiceInput[],
    options?: { idempotencyKey?: string },
  ): Promise<Api.CreateInvoiceBatchResponse>;
  // Read methods accept an AbortSignal so the query cache (#1265) can
  // cancel superseded requests for real, not just ignore their responses.
  getById(id: string, sellerPublicKey?: string, options?: { signal?: AbortSignal }): Promise<Api.GetInvoiceResponse>;
  getAll(params?: ListInvoicesParams, options?: { signal?: AbortSignal }): Promise<Api.ListInvoicesResponse>;
  getPaymentInfo(id: string, options?: { signal?: AbortSignal }): Promise<Api.GetPaymentInfoResponse>;
  getHistory(id: string, sellerPublicKey?: string, options?: { signal?: AbortSignal }): Promise<Api.GetInvoiceHistoryResponse>;
  getProofDigest(id: string, sellerPublicKey: string): Promise<Api.GetProofDigestResponse>;
  prepareAnchorProof(id: string, digest: string, sellerPublicKey: string, scheme?: string): Promise<Api.PrepareAnchorResponse>;
  anchorProof(id: string, payload: Api.AnchorInvoiceBody): Promise<Api.AnchorInvoiceResponse>;
  cancel(id: string, sellerPublicKey: string): Promise<Api.CancelInvoiceResponse>;
  duplicate(id: string, data: Api.DuplicateInvoiceBody): Promise<Api.DuplicateInvoiceResponse>;
  markUncollectible(id: string, sellerPublicKey: string): Promise<Api.MarkUncollectibleResponse>;
  extendExpiry(id: string, data: Api.ExtendInvoiceExpiryBody): Promise<Api.ExtendInvoiceExpiryResponse>;
  refund(id: string, data: Api.RefundInvoiceBody): Promise<Api.RefundInvoiceResponse>;
  /** Server-rendered proof PDF: the owning seller's key, or a signed payer token. */
  downloadProofPdf(
    id: string,
    access: { sellerPublicKey: string; includeCustomerEmail?: boolean } | { token: string },
  ): Promise<Blob>;
  createProofLink(id: string, data?: { sellerPublicKey?: string; ttlSeconds?: number }): Promise<ProofLinkResponse>;
  sendEmail(id: string, data: SendInvoiceEmailBody): Promise<SendInvoiceEmailResponse>;
  verify(
    id: string,
    txHash: string,
    payerInfo?: Pick<Api.VerifyPaymentBody, 'payerName' | 'payerEmail'>,
  ): Promise<Api.VerifyPaymentResponse>;
  lookupInvoices(sellerPublicKey: string, txHashes: string[]): Promise<Api.LookupInvoicesResponse>;
  getStats(sellerPublicKey?: string, options?: { signal?: AbortSignal }): Promise<Api.GetInvoiceStatsResponse>;
}

/**
 * Stellar helpers. Only `getAccount` exists on the MVP server; the others are
 * served by the mock only and have no backend route (kept for the demo UI).
 */
export interface StellarApi {
  getAccount(publicKey?: string): Promise<Api.GetStellarAccountResponse>;
  getPayments(publicKey?: string, limit?: number): Promise<{ success: boolean; data: unknown[] }>;
  getTransaction(hash: string): Promise<{ success: boolean; data: unknown }>;
  verifyPayment(txHash: string, memo: string, amount: string): Promise<{ success: boolean; data: unknown }>;
}

/** `/api/health` as typed by the backend; the mock reports a subset. */
export type HealthCheck = () => Promise<Partial<Api.GetHealthResponse>>;

export type ImportInvoiceBackupResponse = Api.ImportInvoicesResponse;

export interface ProofLinkResponse {
  success: true;
  data: { token: string; path: string; url?: string; expiresAt: string };
}

export interface SendInvoiceEmailBody {
  sellerPublicKey: string;
  template?: 'invoice_issued' | 'payment_reminder' | 'receipt';
  resend?: boolean;
}

export interface SendInvoiceEmailResponse {
  success: true;
  data: { messageId: string; template: string; status: string; duplicate: boolean };
}
