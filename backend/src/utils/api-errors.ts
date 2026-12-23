import { VerifyErrorCode, VerifyErrorMessages } from './verify-errors';

/**
 * Single registry of API error codes.
 *
 * Every error a client can receive maps to one HTTP status and one
 * client-safe message. Internal error text (Postgres, Horizon, nodemailer,
 * the Stellar SDK) must never be sent to a client; it is logged instead.
 */
export interface ApiErrorDefinition {
  readonly status: number;
  readonly message: string;
}

export const API_ERROR_REGISTRY = Object.freeze({
  // --- Validation / request shape -------------------------------------
  VALIDATION_ERROR: { status: 400, message: 'Validation failed' },
  MALFORMED_JSON: { status: 400, message: 'Malformed JSON body' },
  SELLER_PUBLIC_KEY_REQUIRED: {
    status: 400,
    message: 'sellerPublicKey query parameter is required',
  },

  // --- Verification (names kept stable for the pay page) --------------
  [VerifyErrorCode.TX_HASH_REQUIRED]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.TX_HASH_REQUIRED],
  },
  [VerifyErrorCode.INVOICE_NOT_FOUND]: {
    status: 404,
    message: VerifyErrorMessages[VerifyErrorCode.INVOICE_NOT_FOUND],
  },
  [VerifyErrorCode.NO_PAYMENT_OPERATION]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.NO_PAYMENT_OPERATION],
  },
  [VerifyErrorCode.MEMO_MISMATCH]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.MEMO_MISMATCH],
  },
  [VerifyErrorCode.AMOUNT_MISMATCH]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.AMOUNT_MISMATCH],
  },
  [VerifyErrorCode.DESTINATION_MISMATCH]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.DESTINATION_MISMATCH],
  },
  [VerifyErrorCode.ASSET_MISMATCH]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.ASSET_MISMATCH],
  },
  [VerifyErrorCode.INVOICE_ALREADY_PAID]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.INVOICE_ALREADY_PAID],
  },
  [VerifyErrorCode.INVOICE_NOT_PENDING]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.INVOICE_NOT_PENDING],
  },
  [VerifyErrorCode.INVOICE_EXPIRED]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.INVOICE_EXPIRED],
  },
  [VerifyErrorCode.VERIFY_FAILED]: {
    status: 500,
    message: VerifyErrorMessages[VerifyErrorCode.VERIFY_FAILED],
  },

  // --- Invoices -------------------------------------------------------
  INVOICE_NOT_CANCELLABLE: {
    status: 400,
    message: 'Invoice not found or already processed',
  },
  IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Request conflicts with an earlier request',
  },

  // --- Routing / server -----------------------------------------------
  UNAUTHORIZED: { status: 401, message: 'Authentication required' },
  ENDPOINT_NOT_FOUND: { status: 404, message: 'Endpoint not found' },
  INTERNAL_ERROR: { status: 500, message: 'Internal server error' },
}) satisfies Record<string, ApiErrorDefinition>;

export type ApiErrorCode = keyof typeof API_ERROR_REGISTRY;

export interface ApiErrorBody {
  success: false;
  code: ApiErrorCode;
  error: string;
  requestId: string;
  details?: unknown;
}

/**
 * An error that already carries a stable API code and optional field details.
 */
export class AppError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: ApiErrorCode, details?: unknown) {
    const definition = API_ERROR_REGISTRY[code];
    super(definition.message);
    this.name = 'AppError';
    this.code = code;
    this.status = definition.status;
    this.details = details;
  }
}

export function getApiErrorDefinition(code: ApiErrorCode): ApiErrorDefinition {
  return API_ERROR_REGISTRY[code];
}

export function buildErrorBody(
  code: ApiErrorCode,
  requestId: string,
  details?: unknown,
): ApiErrorBody {
  const { message } = API_ERROR_REGISTRY[code];
  const body: ApiErrorBody = {
    success: false,
    code,
    error: message,
    requestId,
  };
  if (details !== undefined) {
    body.details = details;
  }
  return body;
}

export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(API_ERROR_REGISTRY, value);
}

export default {
  API_ERROR_REGISTRY,
  AppError,
  buildErrorBody,
  getApiErrorDefinition,
  isApiErrorCode,
};
