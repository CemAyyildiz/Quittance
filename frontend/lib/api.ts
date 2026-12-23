import axios from 'axios';
import { mockInvoiceApi, mockStellarApi, mockHealthCheck } from './mock-api';
import { isMockEnabled } from './api-config';
import type {
  AnchorPrepareResult,
  ApiEnvelope,
  BatchCreateResult,
  CreateInvoiceResult,
  DuplicateInvoiceResult,
  Invoice,
  InvoiceHistoryEntry,
  InvoiceListParams,
  InvoiceStats,
  PaymentInfo,
  ProofDigestResult,
} from './queries/types';

// Mock API is for local development only.
// Production/demo must use the real API (default when unset).
const USE_MOCK_API = isMockEnabled();
const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001/api';

const api = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

/**
 * Server-sent event stream URLs (see useInvoiceEvents). Null under the mock
 * API, which has no streams: the hook then falls back to slow polling.
 */
export function invoiceEventsUrl(invoiceId: string): string | null {
  if (USE_MOCK_API || !invoiceId) return null;
  return `${API_URL}/invoices/${encodeURIComponent(invoiceId)}/events`;
}

export function sellerEventsUrl(sellerPublicKey: string | null | undefined): string | null {
  if (USE_MOCK_API || !sellerPublicKey) return null;
  return `${API_URL}/events?sellerPublicKey=${encodeURIComponent(sellerPublicKey)}`;
}

export async function importInvoiceBackup(sellerPublicKey: string, invoices: unknown) {
  const response = await api.post('/invoices/import', invoices, { params: { sellerPublicKey } });
  return response.data as { success: true; data: { imported: number; skippedIds: string[] } };
}

api.interceptors.response.use(
  (response) => response,
  (error) => {
    console.error('API Error:', error.response?.data || error.message);
    return Promise.reject(error);
  }
);
/** Absolute URL for an API path such as `/api/invoices/x/proof.pdf?token=...`. */
export function apiAbsoluteUrl(path: string): string {
  const base = /^https?:\/\//i.test(API_URL)
    ? API_URL
    : `${typeof window !== 'undefined' ? window.location.origin : 'http://localhost'}${API_URL}`;
  return new URL(path, base).toString();
}

export interface CreateInvoiceInput {
  amount: number;
  lineItems?: Array<{ label: string; quantity: number; unitPrice: number }>;
  assetCode?: string;
  assetIssuer?: string;
  description?: string;
  memo?: string;
  customerName?: string;
  customerEmail?: string;
  expiresInDays?: number;
  expiresAt?: string;
  sellerPublicKey?: string;
  sellerName?: string;
  sellerEmail?: string;
  acknowledgeNoTrustline?: boolean;
}

/**
 * The typed invoice API (#1265). There is no generated client in this
 * repo, so the shapes in `lib/queries/types.ts` mirror the backend DTO;
 * the real and mock implementations both satisfy this interface, which
 * is what lets mock mode run through the same query hooks. Read methods
 * accept an `AbortSignal` so the query cache can cancel superseded
 * requests for real, not just ignore their responses.
 */
export interface InvoiceApi {
  create(
    data: CreateInvoiceInput,
    options?: { idempotencyKey?: string },
  ): Promise<ApiEnvelope<CreateInvoiceResult>>;
  /** Atomic batch create (#1266): every row or none, in input order. */
  createBatch(
    sellerPublicKey: string,
    invoices: CreateInvoiceInput[],
    options?: { idempotencyKey?: string },
  ): Promise<ApiEnvelope<BatchCreateResult>>;
  getById(
    id: string,
    sellerPublicKey?: string,
    options?: { signal?: AbortSignal },
  ): Promise<ApiEnvelope<Invoice>>;
  getAll(
    params?: InvoiceListParams & { sellerPublicKey?: string },
    options?: { signal?: AbortSignal },
  ): Promise<ApiEnvelope<Invoice[]>>;
  getPaymentInfo(
    id: string,
    options?: { signal?: AbortSignal },
  ): Promise<ApiEnvelope<PaymentInfo>>;
  getHistory(
    id: string,
    sellerPublicKey?: string,
    options?: { signal?: AbortSignal },
  ): Promise<ApiEnvelope<InvoiceHistoryEntry[]>>;
  getProofDigest(
    id: string,
    sellerPublicKey: string,
  ): Promise<ApiEnvelope<ProofDigestResult>>;
  /** Server-rendered proof PDF (#1262): owning seller key or signed token. */
  downloadProofPdf(
    id: string,
    access: { sellerPublicKey: string; includeCustomerEmail?: boolean } | { token: string },
  ): Promise<Blob>;
  /** Signed, expiring link to the proof PDF for the payer. */
  createProofLink(
    id: string,
    data?: { sellerPublicKey?: string; ttlSeconds?: number },
  ): Promise<{
    success: true;
    data: { token: string; path: string; url?: string; expiresAt: string };
  }>;
  prepareAnchorProof(
    id: string,
    digest: string,
    sellerPublicKey: string,
    scheme?: string,
  ): Promise<ApiEnvelope<AnchorPrepareResult>>;
  anchorProof(
    id: string,
    payload: { digest: string; scheme?: string; txHash: string; sellerPublicKey: string },
  ): Promise<ApiEnvelope<Invoice>>;
  cancel(id: string, sellerPublicKey: string): Promise<ApiEnvelope<Invoice>>;
  duplicate(
    id: string,
    data: { sellerPublicKey: string; copyCustomerEmail?: boolean },
  ): Promise<ApiEnvelope<DuplicateInvoiceResult>>;
  markUncollectible(
    id: string,
    sellerPublicKey: string,
  ): Promise<ApiEnvelope<Invoice>>;
  sendEmail(
    id: string,
    data: { sellerPublicKey: string; template?: 'invoice_issued' | 'payment_reminder' | 'receipt'; resend?: boolean },
  ): Promise<{
    success: true;
    data: { messageId: string; template: string; status: string; duplicate: boolean };
  }>;
  extendExpiry(
    id: string,
    data: { sellerPublicKey: string; expiresAt: string },
  ): Promise<ApiEnvelope<Invoice>>;
  refund(
    id: string,
    data: { sellerPublicKey: string; refundTxHash: string },
  ): Promise<ApiEnvelope<Invoice>>;
  verify(
    id: string,
    txHash: string,
    payerInfo?: { payerName?: string; payerEmail?: string },
  ): Promise<ApiEnvelope<Invoice>>;
  getStats(
    sellerPublicKey?: string,
    options?: { signal?: AbortSignal },
  ): Promise<ApiEnvelope<InvoiceStats[]>>;
}

const realInvoiceApi: InvoiceApi = {
  create: async (data, options) => {
    // A key per submit attempt lets the backend return the original invoice
    // if the same submit reaches it twice.
    const response = await api.post('/invoices', data, {
      headers: options?.idempotencyKey
        ? { 'Idempotency-Key': options.idempotencyKey }
        : undefined,
    });
    return response.data;
  },

  createBatch: async (sellerPublicKey, invoices, options) => {
    const response = await api.post(
      '/invoices/batch',
      { sellerPublicKey, invoices },
      {
        headers: options?.idempotencyKey
          ? { 'Idempotency-Key': options.idempotencyKey }
          : undefined,
      },
    );
    return response.data;
  },

  getById: async (id, sellerPublicKey, options) => {
    const response = await api.get(`/invoices/${id}`, {
      params: sellerPublicKey ? { sellerPublicKey } : undefined,
      signal: options?.signal,
    });
    return response.data;
  },

  getAll: async (params, options) => {
    const response = await api.get('/invoices', {
      params,
      signal: options?.signal,
    });
    return response.data;
  },

  getPaymentInfo: async (id, options) => {
    const response = await api.get(`/invoices/${id}/payment-info`, {
      signal: options?.signal,
    });
    return response.data;
  },

  // Seller-only append-only status trail (the payer page never calls this).
  getHistory: async (id, sellerPublicKey, options) => {
    const response = await api.get(`/invoices/${id}/history`, {
      params: sellerPublicKey ? { sellerPublicKey } : undefined,
      signal: options?.signal,
    });
    return response.data;
  },

  // Unified receipt digest (scheme quittance-receipt-v1) the seller writes
  // on chain — the same value the invoice DTO publishes as receiptDigest.
  getProofDigest: async (id, sellerPublicKey) => {
    const response = await api.get(`/invoices/${id}/proof-digest`, {
      params: { sellerPublicKey },
    });
    return response.data;
  },

  /**
   * The server-rendered proof PDF (paid or refunded invoices): the owning
   * seller passes their key, anyone else a signed token from createProofLink.
   */
  downloadProofPdf: async (
    id: string,
    access: { sellerPublicKey: string; includeCustomerEmail?: boolean } | { token: string },
  ): Promise<Blob> => {
    const params =
      'token' in access
        ? { token: access.token }
        : {
            sellerPublicKey: access.sellerPublicKey,
            ...(access.includeCustomerEmail ? { includeCustomerEmail: 'true' } : {}),
          };
    const response = await api.get(`/invoices/${id}/proof.pdf`, { params, responseType: 'blob' });
    return response.data as Blob;
  },

  /** A signed, expiring link to the proof PDF. */
  createProofLink: async (id: string, data: { sellerPublicKey?: string; ttlSeconds?: number } = {}) => {
    const response = await api.post(`/invoices/${id}/proof-link`, data);
    return response.data as {
      success: true;
      data: { token: string; path: string; url?: string; expiresAt: string };
    };
  },

  prepareAnchorProof: async (id, digest, sellerPublicKey, scheme) => {
    const response = await api.post(`/invoices/${id}/anchor/prepare`, {
      digest,
      scheme,
      sellerPublicKey,
    });
    return response.data;
  },

  anchorProof: async (id, payload) => {
    const response = await api.post(`/invoices/${id}/anchor`, payload);
    return response.data;
  },

  cancel: async (id, sellerPublicKey) => {
    const response = await api.post(`/invoices/${id}/cancel`, {
      sellerPublicKey,
    });
    return response.data;
  },

  duplicate: async (id, data) => {
    const response = await api.post(`/invoices/${id}/duplicate`, data);
    return response.data;
  },

  markUncollectible: async (id, sellerPublicKey) => {
    const response = await api.post(`/invoices/${id}/uncollectible`, { sellerPublicKey });
    return response.data;
  },

  /**
   * Queue an email for this invoice (202 with the message id). Fails with
   * code SMTP_NOT_CONFIGURED when the server cannot send email; callers then
   * fall back to a mailto: link.
   */
  sendEmail: async (
    id: string,
    data: { sellerPublicKey: string; template?: 'invoice_issued' | 'payment_reminder' | 'receipt'; resend?: boolean },
  ) => {
    const response = await api.post(`/invoices/${id}/send`, data);
    return response.data as {
      success: true;
      data: { messageId: string; template: string; status: string; duplicate: boolean };
    };
  },

  extendExpiry: async (id: string, data: { sellerPublicKey: string; expiresAt: string }) => {
    const response = await api.post(`/invoices/${id}/extend-expiry`, data);
    return response.data;
  },

  refund: async (id, data) => {
    const response = await api.post(`/invoices/${id}/refund`, data);
    return response.data;
  },

  verify: async (id, txHash, payerInfo) => {
    const response = await api.post(`/invoices/${id}/verify`, {
      txHash,
      ...payerInfo,
    });
    return response.data;
  },

  getStats: async (sellerPublicKey, options) => {
    const response = await api.get('/invoices/stats', {
      params: sellerPublicKey ? { sellerPublicKey } : undefined,
      signal: options?.signal,
    });
    return response.data;
  },
};

export const invoiceApi: InvoiceApi = USE_MOCK_API
  ? // The mock mirrors the real response shapes (see lib/mock-api.ts).
    (mockInvoiceApi as unknown as InvoiceApi)
  : realInvoiceApi;

// Stellar APIs
export const stellarApi = USE_MOCK_API ? mockStellarApi : {
  getAccount: async (publicKey?: string) => {
    const response = await api.get('/stellar/account', {
      params: { publicKey },
    });
    return response.data;
  },

  getPayments: async (publicKey?: string, limit?: number) => {
    const response = await api.get('/stellar/payments', {
      params: { publicKey, limit },
    });
    return response.data;
  },

  getTransaction: async (hash: string) => {
    const response = await api.get(`/stellar/transaction/${hash}`);
    return response.data;
  },

  verifyPayment: async (txHash: string, memo: string, amount: string) => {
    const response = await api.post('/stellar/verify-payment', {
      txHash,
      memo,
      amount,
    });
    return response.data;
  },
};

// Health check
export const healthCheck = USE_MOCK_API ? mockHealthCheck : async () => {
  const response = await api.get('/health');
  return response.data;
};

export default api;

