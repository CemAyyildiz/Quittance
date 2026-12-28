/* eslint-disable no-unused-vars -- public interface parameter names document the request contract. */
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

/**
 * Query for `invoiceApi.getAll`; numbers are accepted for convenience and sent
 * as strings. `sellerPublicKey` scopes the mock API; the real API takes the
 * seller from the session and does not send it.
 */
export type ListInvoicesParams = Partial<Omit<Api.ListInvoicesQuery, 'limit' | 'offset' | 'sellerPublicKey'>> & {
  limit?: number;
  offset?: number;
  sellerPublicKey?: string;
};

/**
 * A seller request body plus the connected seller. The real API identifies
 * the seller by the session token and strips this field before sending; the
 * mock API uses it for its ownership checks.
 */
export type WithSeller<T> = Omit<T, 'sellerPublicKey'> & { sellerPublicKey: string };

export interface InvoiceApi {
  getUnmatchedPayments(_limit?: number, _offset?: number, _invoiceId?: string): Promise<Api.ListUnmatchedPaymentsResponse>;
  resolveUnmatchedPayment(_id: string, _body: Api.ResolveUnmatchedPaymentBody): Promise<Api.ResolveUnmatchedPaymentResponse>;
  applyUnmatchedPayment(_id: string): Promise<Api.ApplyUnmatchedPaymentResponse>;
  create(_data: CreateInvoiceInput, _options?: { idempotencyKey?: string }): Promise<Api.CreateInvoiceResponse>;
  /**
   * Atomic batch create (#1266): every row or none, in input order.
   * `sellerPublicKey` scopes the mock API; the real API takes the seller
   * from the session and every row must belong to that account.
   */
  createBatch(
    _sellerPublicKey: string,
    _invoices: CreateInvoiceInput[],
    _options?: { idempotencyKey?: string },
  ): Promise<Api.CreateInvoiceBatchResponse>;
  // Read methods accept an AbortSignal so the query cache (#1265) can
  // cancel superseded requests for real, not just ignore their responses.
  getById(_id: string, _sellerPublicKey?: string, _options?: { signal?: AbortSignal }): Promise<Api.GetInvoiceResponse>;
  getAll(_params?: ListInvoicesParams, _options?: { signal?: AbortSignal }): Promise<Api.ListInvoicesResponse>;
  getPaymentInfo(_id: string, _options?: { signal?: AbortSignal }): Promise<Api.GetPaymentInfoResponse>;
  getHistory(_id: string, _sellerPublicKey?: string, _options?: { signal?: AbortSignal }): Promise<Api.GetInvoiceHistoryResponse>;
  getProofDigest(id: string, sellerPublicKey: string): Promise<Api.GetProofDigestResponse>;
  prepareAnchorProof(id: string, digest: string, sellerPublicKey: string, scheme?: string): Promise<Api.PrepareAnchorResponse>;
  anchorProof(id: string, payload: WithSeller<Api.AnchorInvoiceBody>): Promise<Api.AnchorInvoiceResponse>;
  getAnchorProof(id: string, sellerPublicKey: string): Promise<Api.GetAnchorProofResponse>;
  prepareBatchAnchor(invoiceIds: string[], sellerPublicKey: string): Promise<Api.PrepareBatchAnchorResponse>;
  anchorBatch(payload: WithSeller<Api.AnchorBatchBody>): Promise<Api.AnchorBatchResponse>;
  verifyAnchor(id: string, sellerPublicKey: string): Promise<Api.VerifyAnchorResponse>;
  updateDescription(id: string, data: WithSeller<Api.UpdateInvoiceBody>): Promise<Api.UpdateInvoiceResponse>;
  cancel(id: string, sellerPublicKey: string): Promise<Api.CancelInvoiceResponse>;
  duplicate(id: string, data: WithSeller<Api.DuplicateInvoiceBody>): Promise<Api.DuplicateInvoiceResponse>;
  markUncollectible(id: string, sellerPublicKey: string): Promise<Api.MarkUncollectibleResponse>;
  extendExpiry(id: string, data: WithSeller<Api.ExtendInvoiceExpiryBody>): Promise<Api.ExtendInvoiceExpiryResponse>;
  refund(id: string, data: WithSeller<Api.RefundInvoiceBody>): Promise<Api.RefundInvoiceResponse>;
  confirmEscrow(id: string, data: WithSeller<Api.ConfirmEscrowInvoiceBody>): Promise<Api.ConfirmEscrowInvoiceResponse>;
  /** Server-rendered proof PDF: the owning seller (with their session), or a signed payer token. */
  downloadProofPdf(
    id: string,
    access: { sellerPublicKey: string; includeCustomerEmail?: boolean } | { token: string },
  ): Promise<Blob>;
  createProofLink(id: string, data?: { sellerPublicKey?: string; ttlSeconds?: number }): Promise<ProofLinkResponse>;
  sendEmail(id: string, data: SendInvoiceEmailBody): Promise<SendInvoiceEmailResponse>;
  verify(
    id: string,
    txHash: string,
    payerInfo?: Pick<Api.VerifyPaymentBody, 'payerName' | 'payerEmail' | 'submittedAt'>,
  ): Promise<Api.VerifyPaymentResponse>;
  /** Record a claimable-balance creation, seller claim or payer reclaim (#1244). */
  verifyClaimable(id: string, txHash: string): Promise<Api.VerifyClaimableResponse>;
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
