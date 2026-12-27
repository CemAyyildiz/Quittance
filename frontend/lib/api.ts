import axios from 'axios';
import { mockInvoiceApi, mockStellarApi, mockHealthCheck, mockPayerApi } from './mock-api';
import { isMockEnabled } from './api-config';
import { getPublicConfig } from './config';
import { clearSellerSession, getActingFor, getSellerToken, isSellerSessionError, readSellerSession } from './seller-session';
import { clearPayerSession, getPayerToken, isPayerSessionError } from './payer-session';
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
 * Seller-only calls. Only this client sends the seller session token; the
 * pay page and other public reads use `api`, which never carries it. The
 * backend takes the seller from the session, so these calls do not send a
 * sellerPublicKey (except in the create body, where it names the payee).
 */
export const sellerApi = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

sellerApi.interceptors.request.use((config) => {
  const token = getSellerToken();
  if (token) config.headers.set('Authorization', `Bearer ${token}`);
  // A delegate acting for a seller (issue #1209); the backend checks the role.
  const actingFor = token ? getActingFor() : null;
  if (actingFor) config.headers.set('X-Acting-For', actingFor);
  return config;
});

export type SellerRole = 'owner' | 'manager' | 'operator' | 'viewer';
export interface SellerMembership {
  sellerAccount: string;
  role: SellerRole;
}

/** Sellers the signed-in account can act for, itself (owner) first. */
export async function getSellerMemberships(): Promise<SellerMembership[]> {
  const body = await data<{ data: SellerMembership[] }>(sellerApi.get('/seller/memberships'));
  return body.data;
}

/**
 * Receipts of the paying wallet. Only this client sends the payer token
 * (lib/payer-session.ts); it is never sent with seller or public calls.
 */
const payerClient = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

payerClient.interceptors.request.use((config) => {
  const token = getPayerToken();
  if (token) config.headers.set('Authorization', `Bearer ${token}`);
  return config;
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
  _sellerPublicKey: string,
  invoices: Api.ImportInvoicesBody | unknown,
): Promise<ImportInvoiceBackupResponse> {
  return data(sellerApi.post('/invoices/import', invoices));
}

/**
 * Server-sent event stream URLs (see useInvoiceEvents). Null under the mock
 * API, which has no streams: the hook then falls back to slow polling.
 */
export function invoiceEventsUrl(invoiceId: string): string | null {
  if (USE_MOCK_API || !invoiceId) return null;
  return `${API_URL}/invoices/${encodeURIComponent(invoiceId)}/events`;
}

/**
 * The seller's event stream. EventSource cannot send headers, so the session
 * token goes in `access_token`; without a session for this seller there is
 * no stream (the dashboard then shows the sign-in action).
 */
export function sellerEventsUrl(sellerPublicKey: string | null | undefined): string | null {
  if (USE_MOCK_API || !sellerPublicKey) return null;
  const session = readSellerSession(sellerPublicKey);
  if (!session) return null;
  return `${API_URL}/events?access_token=${encodeURIComponent(session.token)}`;
}

const logError = (error: any) => {
  console.error('API Error:', error.response?.data || error.message);
  return Promise.reject(error);
};

api.interceptors.response.use((response) => response, logError);

// A rejected session is dropped so the page asks the seller to sign in again.
sellerApi.interceptors.response.use(
  (response) => response,
  (error) => {
    if (isSellerSessionError(error)) clearSellerSession();
    return logError(error);
  },
);

payerClient.interceptors.response.use(
  (response) => response,
  (error) => {
    if (isPayerSessionError(error)) clearPayerSession();
    return logError(error);
  },
);

export type PayerReceipt = Api.PayerReceipt;

export const payerApi = USE_MOCK_API ? mockPayerApi : {
  list: (params?: { limit?: number; offset?: number }): Promise<Api.ListPayerReceiptsResponse> =>
    data(payerClient.get('/payer/receipts', { params })),
  getById: (id: string): Promise<Api.GetPayerReceiptResponse> =>
    data(payerClient.get(`/payer/receipts/${encodeURIComponent(id)}`)),
};

type WithoutSeller<T> = Omit<T, 'sellerPublicKey'>;

/** The real API takes the seller from the session; the field is for the mock only. */
function withoutSeller<T extends { sellerPublicKey?: string }>(body: T): WithoutSeller<T> {
  const { sellerPublicKey: _seller, ...rest } = body;
  return rest;
}

/** Absolute URL for an API path such as `/api/invoices/x/proof.pdf?token=...`. */
export function apiAbsoluteUrl(path: string): string {
  const base = /^https?:\/\//i.test(API_URL)
    ? API_URL
    : `${typeof window !== 'undefined' ? window.location.origin : 'http://localhost'}${API_URL}`;
  return new URL(path, base).toString();
}

const realInvoiceApi: InvoiceApi = {
  getUnmatchedPayments: (limit = 50, offset = 0, invoiceId) => data(sellerApi.get('/unmatched-payments', { params: { limit, offset, invoiceId } })),
  resolveUnmatchedPayment: (id, body) => data(sellerApi.post(`/unmatched-payments/${encodeURIComponent(id)}/resolve`, body)),
  applyUnmatchedPayment: (id) => data(sellerApi.post(`/unmatched-payments/${encodeURIComponent(id)}/apply`)),
  create: (body, options) =>
    // A key per submit attempt lets the backend return the original invoice
    // if the same submit reaches it twice.
    data(sellerApi.post('/invoices', body, {
      headers: options?.idempotencyKey
        ? { 'Idempotency-Key': options.idempotencyKey }
        : undefined,
    })),

  // Atomic batch create (#1266): every row or none, weighted rate-limit
  // cost and idempotent under the same key, like the single create. The
  // seller session identifies the seller; rows name it as the payee.
  createBatch: (_sellerPublicKey, invoices, options) =>
    data(sellerApi.post('/invoices/batch', { invoices }, {
      headers: options?.idempotencyKey
        ? { 'Idempotency-Key': options.idempotencyKey }
        : undefined,
    })),

  // Public read. The seller view sends the session (when there is one) so
  // the owner also receives the private contact fields.
  getById: (id, sellerPublicKey, options) =>
    data((sellerPublicKey ? sellerApi : api).get(invoicePath(id), { signal: options?.signal })),

  getAll: (params?: ListInvoicesParams, options?: { signal?: AbortSignal }) =>
    data(
      sellerApi.get('/invoices', {
        params: params ? withoutSeller(params) : undefined,
        signal: options?.signal,
      }),
    ),

  getPaymentInfo: (id, options) =>
    data(api.get(invoicePath(id, '/payment-info'), { signal: options?.signal })),

  // Seller-only append-only status trail (the payer page never calls this).
  getHistory: (id, _sellerPublicKey, options) =>
    data(sellerApi.get(invoicePath(id, '/history'), { signal: options?.signal })),

  // Canonical digest for the receipt the seller writes on chain.
  getProofDigest: (id) => data(sellerApi.get(invoicePath(id, '/proof-digest'))),

  /**
   * The server-rendered proof PDF (paid or refunded invoices): the owning
   * seller with their session, anyone else with a signed token from
   * createProofLink.
   */
  downloadProofPdf: async (id, access) => {
    const response =
      'token' in access
        ? await api.get(invoicePath(id, '/proof.pdf'), {
            params: { token: access.token },
            responseType: 'blob',
          })
        : await sellerApi.get(invoicePath(id, '/proof.pdf'), {
            params: access.includeCustomerEmail ? { includeCustomerEmail: 'true' } : undefined,
            responseType: 'blob',
          });
    return response.data as Blob;
  },

  /** A signed, expiring link to the proof PDF. */
  createProofLink: (id, body = {}) =>
    data(sellerApi.post(invoicePath(id, '/proof-link'), withoutSeller(body))),

  // Unified receipt digest (scheme quittance-receipt-v1) the seller writes
  // on chain — the same value the invoice DTO publishes as receiptDigest.
  prepareAnchorProof: (id, digest, _sellerPublicKey, scheme) =>
    data(sellerApi.post(invoicePath(id, '/anchor/prepare'), { digest, scheme })),

  anchorProof: (id, payload) => data(sellerApi.post(invoicePath(id, '/anchor'), withoutSeller(payload))),
  verifyAnchor: (id, sellerPublicKey) =>
    data(sellerApi.post(invoicePath(id, '/anchor/verify'))),

  // Merkle batch anchoring.
  getAnchorProof: (id) => data(sellerApi.get(invoicePath(id, '/anchor-proof'))),
  prepareBatchAnchor: (invoiceIds) => data(sellerApi.post('/anchors/batch/prepare', { invoiceIds })),
  anchorBatch: (payload) => data(sellerApi.post('/anchors/batch', withoutSeller(payload))),

  // Edit the description of a pending invoice (owner only).
  updateDescription: (id, body) => data(sellerApi.patch(invoicePath(id), withoutSeller(body))),

  cancel: (id) => data(sellerApi.post(invoicePath(id, '/cancel'))),

  duplicate: (id, body) => data(sellerApi.post(invoicePath(id, '/duplicate'), withoutSeller(body))),

  markUncollectible: (id) => data(sellerApi.post(invoicePath(id, '/uncollectible'))),

  /**
   * Queue an email for this invoice (202 with the message id). Fails with
   * code SMTP_NOT_CONFIGURED when the server cannot send email; callers then
   * fall back to a mailto: link.
   */
  sendEmail: (id, body) => data(sellerApi.post(invoicePath(id, '/send'), withoutSeller(body))),

  extendExpiry: (id, body) => data(sellerApi.post(invoicePath(id, '/extend-expiry'), withoutSeller(body))),

  refund: (id, body) => data(sellerApi.post(invoicePath(id, '/refund'), withoutSeller(body))),

  confirmEscrow: (id, body) =>
    data(sellerApi.post(invoicePath(id, '/escrow/confirm'), withoutSeller(body))),

  verify: (id, txHash, payerInfo) =>
    data(api.post(invoicePath(id, '/verify'), { txHash, ...payerInfo } satisfies Api.VerifyPaymentBody)),

  // Claimable-balance payments (#1244). Sent with the seller session when one
  // exists, because a seller claim requires it.
  verifyClaimable: (id, txHash) =>
    data(sellerApi.post(invoicePath(id, '/claimable/verify'), { txHash })),

  // Map transaction hashes to this seller's invoices (#1270).
  lookupInvoices: (_sellerPublicKey, txHashes) =>
    data(sellerApi.post('/invoices/lookup', { txHashes })),

  getStats: (_sellerPublicKey, options) =>
    data(sellerApi.get('/invoices/stats', { signal: options?.signal })),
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
  getSubscriptions: async (_sellerPublicKey: string) => {
    const response = await sellerApi.get('/recurring/subscriptions');
    return response.data;
  },
};

// Health check
export const healthCheck: HealthCheck = USE_MOCK_API
  ? mockHealthCheck
  : () => data(api.get('/health'));

export default api;

/** Ask the API for a sponsor-signed transaction that opens the payer's trustline (#1242). */
export async function requestTrustlineSponsorship(invoiceId: string, payerAddress: string) {
  const response = await data<Api.SponsorTrustlineResponse>(
    api.post(invoicePath(invoiceId, '/sponsor-trustline'), { payerAddress } satisfies Api.SponsorTrustlineBody),
  );
  return response.data;
}

/**
 * Ask the API to wrap the payer-signed invoice payment in a sponsor-paid fee
 * bump (#1241). Resolves to undefined when sponsorship declines, so the caller
 * submits the payment with payer-paid fees instead.
 */
export async function requestFeeSponsorship(
  invoiceId: string,
  innerTransactionXdr: string,
  payerAddress: string,
): Promise<string | undefined> {
  if (USE_MOCK_API) return undefined;
  try {
    const response = await data<Api.SponsorInvoiceFeeResponse>(
      api.post(
        invoicePath(invoiceId, '/sponsor-fee'),
        { innerTransactionXdr, payerAddress } satisfies Api.SponsorInvoiceFeeBody,
      ),
    );
    return typeof response.data?.signedXdr === 'string' ? response.data.signedXdr : undefined;
  } catch {
    return undefined;
  }
}

/** Report the submitted sponsored trustline so the operator can track it. */
export async function confirmTrustlineSponsorship(invoiceId: string, txHash: string) {
  return data<Api.ConfirmSponsoredTrustlineResponse>(
    api.post(
      invoicePath(invoiceId, '/sponsor-trustline/confirm'),
      { txHash } satisfies Api.ConfirmSponsoredTrustlineBody,
    ),
  );
}

/** Request an on-demand restore of an archived receipt anchor (#1238). Needs the seller session. */
export async function restoreArchivedAnchor(invoiceId: string): Promise<{
  success: true;
  data: {
    status: 'restored' | 'already_live';
    invoiceId: string;
    ledgerKey: string;
    liveUntilLedger: number;
    approximateExpiresAt: string;
    restoreTxHash?: string;
    extendTxHash?: string;
  };
}> {
  return data(sellerApi.post(`/anchors/${encodeURIComponent(invoiceId)}/restore`));
}
