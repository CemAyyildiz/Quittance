import axios from 'axios';
import { mockInvoiceApi, mockStellarApi, mockHealthCheck } from './mock-api';
import { isMockEnabled } from './api-config';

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
 * Normalized API error read from the stable server envelope
 * `{ success: false, code, error, requestId, details? }`.
 *
 * Callers should branch on `code`, never on the message text.
 */
export interface ApiErrorInfo {
  code: string | null;
  message: string;
  requestId: string | null;
  status: number | null;
  details?: unknown;
}

export function parseApiError(error: unknown): ApiErrorInfo {
  const response = (error as { response?: { data?: any; status?: number } } | null)?.response;
  const data = response?.data;
  const code = typeof data?.code === 'string' ? data.code : null;

  if (typeof data?.error === 'string') {
    return {
      code,
      message: data.error,
      requestId: typeof data.requestId === 'string' ? data.requestId : null,
      status: typeof response?.status === 'number' ? response.status : null,
      details: data.details,
    };
  }

  return {
    code,
    message: 'Request failed',
    requestId: null,
    status: typeof response?.status === 'number' ? response.status : null,
  };
}

export function apiErrorCode(error: unknown): string | null {
  return parseApiError(error).code;
}

api.interceptors.response.use(
  (response) => response,
  (error) => {
    const info = parseApiError(error);
    console.error('API Error:', info.code ?? info.message);
    return Promise.reject(error);
  }
);
export const invoiceApi = USE_MOCK_API ? mockInvoiceApi : {
  create: async (data: {
    amount: number;
    assetCode?: string;
    assetIssuer?: string;
    description?: string;
    customerName?: string;
    customerEmail?: string;
    expiresInDays?: number;
    sellerPublicKey?: string;
    sellerName?: string;
    sellerEmail?: string;
  }) => {
    const response = await api.post('/invoices', data);
    return response.data;
  },

  getById: async (id: string) => {
    const response = await api.get(`/invoices/${id}`);
    return response.data;
  },

  getAll: async (params?: {
    status?: string;
    limit?: number;
    offset?: number;
    sellerPublicKey?: string;
  }) => {
    const response = await api.get('/invoices', { params });
    return response.data;
  },

  getPaymentInfo: async (id: string) => {
    const response = await api.get(`/invoices/${id}/payment-info`);
    return response.data;
  },

  cancel: async (id: string) => {
    const response = await api.post(`/invoices/${id}/cancel`);
    return response.data;
  },

  verify: async (id: string, txHash: string, payerInfo?: { payerName?: string; payerEmail?: string }) => {
    const response = await api.post(`/invoices/${id}/verify`, { 
      txHash,
      ...payerInfo 
    });
    return response.data;
  },

  getStats: async (sellerPublicKey?: string) => {
    const response = await api.get('/invoices/stats', {
      params: sellerPublicKey ? { sellerPublicKey } : undefined,
    });
    return response.data;
  },
};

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

