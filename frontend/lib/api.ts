import axios from 'axios';
import { mockInvoiceApi, mockStellarApi, mockHealthCheck } from './mock-api';
import { isMockEnabled } from './api-config';
import routesJson from './generated/routes.json';

// Mock API is for local development only.
// Production/demo must use the real API (default when unset).
const USE_MOCK_API = isMockEnabled();
const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001/api';

export type RouteId = keyof typeof routesJson.routes;

/**
 * Build a request path from a route id in the generated policy table.
 * The base URL already ends with `/api`, so the leading `/api` is removed.
 */
export function routePath(id: RouteId, params?: Record<string, string>): string {
  const definition = routesJson.routes[id];
  if (!definition) {
    throw new Error(`Unknown route id: ${String(id)}`);
  }
  const withoutApiPrefix = definition.path.replace(/^\/api(?=\/|$)/, '') || '/';
  return withoutApiPrefix.replace(/:([A-Za-z0-9_]+)/g, (_match, name: string) => {
    const value = params?.[name];
    if (value === undefined) {
      throw new Error(`Missing parameter "${name}" for route "${id}"`);
    }
    return encodeURIComponent(value);
  });
}

const SELLER_SESSION_STORAGE_KEY = 'seller_session_token';

export function getSellerSessionToken(): string | null {
  if (typeof window === 'undefined' || !window.localStorage) {
    return null;
  }
  try {
    return window.localStorage.getItem(SELLER_SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
}

const api = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

api.interceptors.request.use((config) => {
  const token = getSellerSessionToken();
  if (token) {
    config.headers = config.headers ?? {};
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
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
    const response = await api.post(routePath('createInvoice'), data);
    return response.data;
  },

  getById: async (id: string) => {
    const response = await api.get(routePath('getInvoiceById', { id }));
    return response.data;
  },

  getAll: async (params?: {
    status?: string;
    limit?: number;
    offset?: number;
    sellerPublicKey?: string;
  }) => {
    const response = await api.get(routePath('listInvoices'), { params });
    return response.data;
  },

  getPaymentInfo: async (id: string) => {
    const response = await api.get(routePath('getPaymentInfo', { id }));
    return response.data;
  },

  cancel: async (id: string) => {
    const response = await api.post(routePath('cancelInvoice', { id }));
    return response.data;
  },

  verify: async (id: string, txHash: string, payerInfo?: { payerName?: string; payerEmail?: string }) => {
    const response = await api.post(routePath('verifyPayment', { id }), {
      txHash,
      ...payerInfo
    });
    return response.data;
  },

  getStats: async (sellerPublicKey?: string) => {
    const response = await api.get(routePath('getInvoiceStats'), {
      params: sellerPublicKey ? { sellerPublicKey } : undefined,
    });
    return response.data;
  },
};

// Stellar APIs (dev-only account route; legacy router calls were removed)
export const stellarApi = USE_MOCK_API ? mockStellarApi : {
  getAccount: async (publicKey?: string) => {
    const response = await api.get(routePath('getStellarAccount'), {
      params: { publicKey },
    });
    return response.data;
  },
};

// Health check
export const healthCheck = USE_MOCK_API ? mockHealthCheck : async () => {
  const response = await api.get(routePath('healthCheck'));
  return response.data;
};

export default api;
