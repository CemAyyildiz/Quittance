import axios from 'axios';
import { mockInvoiceApi, mockStellarApi, mockHealthCheck } from './mock-api';
import { isMockEnabled } from './api-config';
import { getPublicConfig } from './config';
import type * as Api from './generated/api-types';
import type {
  HealthCheck,
  ImportInvoiceBackupResponse,
  InvoiceApi,
  ListInvoicesParams,
  StellarApi,
} from './api-contract';

export type * from './api-contract';

// Mock API is for local development only.
// Production/demo must use the real API (default when unset).
const USE_MOCK_API = isMockEnabled();
const API_URL = getPublicConfig().apiUrl;

const api = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

/**
 * The response body for a successful call. Non-2xx responses reject (axios
 * default) with `error.response.data` typed as `Api.ErrorEnvelope`.
 */
async function data<T>(request: Promise<{ data: unknown }>): Promise<T> {
  // The generated types describe exactly what the backend contract test
  // validates, so this is the one place the client trusts the wire format.
  return (await request).data as T;
}

/** Path params are always encoded so an id can never change the route. */
const invoicePath = (id: string, suffix = '') => `/invoices/${encodeURIComponent(id)}${suffix}`;

export async function importInvoiceBackup(
  sellerPublicKey: string,
  invoices: Api.ImportInvoicesBody | unknown,
): Promise<ImportInvoiceBackupResponse> {
  return data(api.post('/invoices/import', invoices, { params: { sellerPublicKey } }));
}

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

api.interceptors.response.use(
  (response) => response,
  (error) => {
    console.error('API Error:', error.response?.data || error.message);
    return Promise.reject(error);
  }
);
export const invoiceApi = USE_MOCK_API ? mockInvoiceApi : {
  create: async (data: {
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
    feeSponsorshipEnabled?: boolean;
  }, options?: { idempotencyKey?: string }) => {

/** Absolute URL for an API path such as `/api/invoices/x/proof.pdf?token=...`. */
export function apiAbsoluteUrl(path: string): string {
  const base = /^https?:\/\//i.test(API_URL)
    ? API_URL
    : `${typeof window !== 'undefined' ? window.location.origin : 'http://localhost'}${API_URL}`;
  return new URL(path, base).toString();
}

const realInvoiceApi: InvoiceApi = {
  create: (body, options) =>
    // A key per submit attempt lets the backend return the original invoice
    // if the same submit reaches it twice.
    data(api.post('/invoices', body, {
      headers: options?.idempotencyKey
        ? { 'Idempotency-Key': options.idempotencyKey }
        : undefined,
    })),

  getById: (id, sellerPublicKey) =>
    data(api.get(invoicePath(id), {
      params: sellerPublicKey ? { sellerPublicKey } : undefined,
    })),

  getAll: (params?: ListInvoicesParams) => data(api.get('/invoices', { params })),

  getPaymentInfo: (id) => data(api.get(invoicePath(id, '/payment-info'))),

  // Seller-only append-only status trail (the payer page never calls this).
  getHistory: (id, sellerPublicKey) =>
    data(api.get(invoicePath(id, '/history'), {
      params: sellerPublicKey ? { sellerPublicKey } : undefined,
    })),

  // Canonical digest for the receipt the seller writes on chain.
  getProofDigest: (id, sellerPublicKey) =>
    data(api.get(invoicePath(id, '/proof-digest'), { params: { sellerPublicKey } })),

  /**
   * The server-rendered proof PDF (paid or refunded invoices): the owning
   * seller passes their key, anyone else a signed token from createProofLink.
   */
  downloadProofPdf: async (id, access) => {
    const params =
      'token' in access
        ? { token: access.token }
        : {
            sellerPublicKey: access.sellerPublicKey,
            ...(access.includeCustomerEmail ? { includeCustomerEmail: 'true' } : {}),
          };
    const response = await api.get(invoicePath(id, '/proof.pdf'), { params, responseType: 'blob' });
    return response.data as Blob;
  },

  /** A signed, expiring link to the proof PDF. */
  createProofLink: (id, body = {}) => data(api.post(invoicePath(id, '/proof-link'), body)),

  prepareAnchorProof: (id, digest, sellerPublicKey) =>
    data(api.post(invoicePath(id, '/anchor/prepare'), { digest, sellerPublicKey } satisfies Api.PrepareAnchorBody)),

  anchorProof: (id, payload) => data(api.post(invoicePath(id, '/anchor'), payload)),

  cancel: (id, sellerPublicKey) =>
    data(api.post(invoicePath(id, '/cancel'), { sellerPublicKey } satisfies Api.CancelInvoiceBody)),

  duplicate: (id, body) => data(api.post(invoicePath(id, '/duplicate'), body)),

  markUncollectible: (id, sellerPublicKey) =>
    data(api.post(invoicePath(id, '/uncollectible'), { sellerPublicKey } satisfies Api.MarkUncollectibleBody)),

  /**
   * Queue an email for this invoice (202 with the message id). Fails with
   * code SMTP_NOT_CONFIGURED when the server cannot send email; callers then
   * fall back to a mailto: link.
   */
  sendEmail: (id, body) => data(api.post(invoicePath(id, '/send'), body)),

  extendExpiry: (id, body) => data(api.post(invoicePath(id, '/extend-expiry'), body)),

  refund: async (id: string, data: {
    sellerPublicKey: string;
    refundTxHash: string;
    paymentTxHash: string;
    refundAmount: string;
  }) => {
    const response = await api.post(`/invoices/${id}/refund`, data);
    return response.data;
  },
  refund: (id, body) => data(api.post(invoicePath(id, '/refund'), body)),

  verify: (id, txHash, payerInfo) =>
    data(api.post(invoicePath(id, '/verify'), { txHash, ...payerInfo } satisfies Api.VerifyPaymentBody)),

  // Map transaction hashes to this seller's invoices (#1270).
  lookupInvoices: (sellerPublicKey, txHashes) =>
    data(api.post('/invoices/lookup', { sellerPublicKey, txHashes } satisfies Api.LookupInvoicesBody)),

  verifyClaimable: async (id: string, txHash: string, sellerPublicKey?: string) => {
    const response = await api.post(`/invoices/${id}/claimable/verify`, { txHash, sellerPublicKey });
    return response.data;
  },

  getStats: async (sellerPublicKey?: string) => {
    const response = await api.get('/invoices/stats', {
      params: sellerPublicKey ? { sellerPublicKey } : undefined,
    })),
};

export const invoiceApi: InvoiceApi = USE_MOCK_API ? mockInvoiceApi : realInvoiceApi;

const realStellarApi: StellarApi = {
  getAccount: (publicKey) => data(api.get('/stellar/account', { params: { publicKey } })),
  // Not served by the MVP backend (no route definition); kept for API parity with the mock.
  getPayments: (publicKey, limit) => data(api.get('/stellar/payments', { params: { publicKey, limit } })),
  getTransaction: (hash) => data(api.get(`/stellar/transaction/${encodeURIComponent(hash)}`)),
  verifyPayment: (txHash, memo, amount) =>
    data(api.post('/stellar/verify-payment', { txHash, memo, amount })),
};

// Stellar APIs
export const stellarApi: StellarApi = USE_MOCK_API ? mockStellarApi : realStellarApi;

// Recurring subscriptions (contract charge history indexed by the backend)
export const recurringApi = {
  getSubscriptions: async (sellerPublicKey: string) => {
    const response = await api.get('/recurring/subscriptions', {
      params: { sellerPublicKey },
    });
    return response.data;
  },
};

// Health check
export const healthCheck: HealthCheck = USE_MOCK_API
  ? mockHealthCheck
  : () => data(api.get('/health'));

export default api;
