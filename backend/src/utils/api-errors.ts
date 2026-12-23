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
  SELLER_REQUIRED: { status: 400, message: 'sellerPublicKey is required' },
  INVALID_IDEMPOTENCY_KEY: {
    status: 400,
    message: 'Idempotency-Key must be a non-empty string of at most 128 characters',
  },
  INVALID_COPY_CUSTOMER_EMAIL: {
    status: 400,
    message: 'copyCustomerEmail must be a boolean',
  },
  INVALID_EXPIRY: { status: 400, message: 'expiresAt must be a valid date' },
  INVALID_FILTER: { status: 400, message: 'Invalid filter value' },
  INVALID_STATUS_FILTER: {
    status: 400,
    message: 'status must be PENDING, PAID, EXPIRED, or CANCELLED',
  },
  INVALID_ASSET_FILTER: {
    status: 400,
    message: 'assetCode must be a non-empty string',
  },
  INVALID_DATE_FILTER: {
    status: 400,
    message: 'Date filters must be valid date strings',
  },
  INVALID_DATE_RANGE: {
    status: 400,
    message: 'createdFrom must be on or before createdTo',
  },
  INVALID_CURSOR: { status: 400, message: 'cursor must be a valid cursor string' },
  INVALID_SEARCH: {
    status: 400,
    message: 'search must be a single string of at least 2 characters',
  },
  INVALID_BACKUP: {
    status: 400,
    message: 'Invalid invoice backup or sellerPublicKey',
  },
  BACKUP_SELLER_MISMATCH: {
    status: 400,
    message: 'Backup contains invoices for another seller',
  },
  BACKUP_DUPLICATE_ID: {
    status: 400,
    message: 'Backup contains duplicate invoice IDs',
  },
  BACKUP_MEMO_IN_USE: {
    status: 400,
    message: 'Backup contains a memo already in use',
  },
  BACKUP_TX_HASH_IN_USE: {
    status: 400,
    message: 'Backup contains a payment hash already in use',
  },

  // --- Verification (names kept stable for the pay page) --------------
  [VerifyErrorCode.TX_HASH_REQUIRED]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.TX_HASH_REQUIRED],
  },
  [VerifyErrorCode.INVALID_TX_HASH]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.INVALID_TX_HASH],
  },
  [VerifyErrorCode.INVOICE_NOT_FOUND]: {
    status: 404,
    message: VerifyErrorMessages[VerifyErrorCode.INVOICE_NOT_FOUND],
  },
  [VerifyErrorCode.TX_NOT_FOUND]: {
    status: 404,
    message: VerifyErrorMessages[VerifyErrorCode.TX_NOT_FOUND],
  },
  [VerifyErrorCode.TX_FAILED]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.TX_FAILED],
  },
  [VerifyErrorCode.NO_PAYMENT_OPERATION]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.NO_PAYMENT_OPERATION],
  },
  [VerifyErrorCode.MISSING_LEDGER_SEQUENCE]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.MISSING_LEDGER_SEQUENCE],
  },
  [VerifyErrorCode.NETWORK_MISMATCH]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.NETWORK_MISMATCH],
  },
  [VerifyErrorCode.INVALID_FEE_BUMP]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.INVALID_FEE_BUMP],
  },
  [VerifyErrorCode.TX_HASH_ALREADY_USED]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.TX_HASH_ALREADY_USED],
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
  [VerifyErrorCode.SELF_PAYMENT]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.SELF_PAYMENT],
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
  [VerifyErrorCode.TX_TIME_BOUNDS_INVALID]: {
    status: 400,
    message: VerifyErrorMessages[VerifyErrorCode.TX_TIME_BOUNDS_INVALID],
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
  NOT_VOIDABLE: { status: 400, message: 'Only a pending invoice can be voided' },
  NOT_OWNER: { status: 403, message: 'Only the owning seller can do this' },
  NOT_PENDING: {
    status: 400,
    message: 'Only pending invoices can be marked uncollectible',
  },
  INVOICE_NOT_PAID: { status: 400, message: 'Invoice is not paid' },
  NOT_EXTENDABLE: { status: 400, message: 'Invoice cannot be extended' },
  ALREADY_EXTENDED: {
    status: 400,
    message: 'Invoice expiry has already been extended once',
  },
  NEW_EXPIRY_NOT_AFTER_OLD: {
    status: 400,
    message: 'New expiry must be strictly later than the current expiry',
  },
  EXTENSION_BEYOND_MAX: {
    status: 400,
    message: 'New expiry cannot be more than 30 days past the original expiry',
  },
  ALREADY_REFUNDED: { status: 400, message: 'Invoice has already been refunded' },
  REFUND_FIELDS_REQUIRED: {
    status: 400,
    message: 'refundTxHash is required',
  },
  REFUND_MISMATCH: {
    status: 400,
    message: 'Refund payment does not reverse this invoice',
  },
  ALREADY_ANCHORED: { status: 409, message: 'Invoice is already anchored' },
  DIGEST_MISMATCH: {
    status: 400,
    message: 'Digest does not match the invoice',
  },
  ANCHOR_CONTRACT_NOT_CONFIGURED: {
    status: 409,
    message: 'Receipt anchoring contract is not configured',
  },
  ANCHOR_TX_NOT_FOUND: {
    status: 400,
    message: 'Anchoring transaction was not found on chain',
  },
  ANCHOR_TX_MISMATCH: {
    status: 400,
    message: 'Transaction does not contain the expected anchor call for this invoice',
  },
  MEMO_IN_USE: {
    status: 409,
    message: 'This memo is already used by a pending invoice.',
  },
  MEMO_GENERATION_FAILED: {
    status: 503,
    message: 'Could not generate a unique memo. Please try again.',
  },
  IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Request conflicts with an earlier request',
  },
  IDEMPOTENCY_KEY_REUSED: {
    status: 409,
    message: 'Idempotency-Key was already used with a different amount or asset.',
  },

  // --- Email ----------------------------------------------------------
  SMTP_NOT_CONFIGURED: {
    status: 503,
    message: 'Email is not configured on this server',
  },
  CUSTOMER_EMAIL_REQUIRED: {
    status: 400,
    message: 'This invoice has no customer email',
  },
  SELLER_EMAIL_REQUIRED: {
    status: 400,
    message: 'Seller email is required to send this email',
  },
  TEMPLATE_NOT_APPLICABLE: {
    status: 409,
    message: 'This email template does not apply to the invoice status',
  },
  RECIPIENT_SUPPRESSED: {
    status: 409,
    message: 'This address has unsubscribed from these emails',
  },
  EMAIL_RATE_LIMITED: { status: 429, message: 'Too many emails, try again later' },
  INVALID_TEMPLATE: {
    status: 400,
    message: 'template must be invoice_issued, payment_reminder or receipt',
  },
  INVALID_PREFERENCES: {
    status: 400,
    message: 'Preferences must be booleans',
  },

  // --- Routing / server -----------------------------------------------
  RATE_LIMITED: { status: 429, message: 'Too many requests. Please try again later.' },
  TOO_MANY_CLIENT_STREAMS: {
    status: 429,
    message: 'Too many open event streams from this client',
  },
  TOO_MANY_STREAMS: { status: 503, message: 'Too many open event streams' },
  SHUTTING_DOWN: { status: 503, message: 'Server is shutting down' },
  UNAUTHORIZED: { status: 401, message: 'Authentication required' },
  ENDPOINT_NOT_FOUND: { status: 404, message: 'Endpoint not found' },
  INTERNAL_ERROR: { status: 500, message: 'Internal server error' },
}) satisfies Record<string, ApiErrorDefinition>;

type RegistryKey = keyof typeof API_ERROR_REGISTRY;

/** Registry keys plus the stable verify codes (string enum members). */
export type ApiErrorCode = RegistryKey | VerifyErrorCode | `${VerifyErrorCode}`;

/** Look up a registry entry for any API code. */
export function registryEntry(code: ApiErrorCode): ApiErrorDefinition {
  return API_ERROR_REGISTRY[code as RegistryKey] as ApiErrorDefinition;
}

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
    const definition = registryEntry(code);
    super(definition.message);
    this.name = 'AppError';
    this.code = code;
    this.status = definition.status;
    this.details = details;
  }
}

export function getApiErrorDefinition(code: ApiErrorCode): ApiErrorDefinition {
  return registryEntry(code);
}

export function buildErrorBody(
  code: ApiErrorCode,
  requestId: string,
  details?: unknown,
): ApiErrorBody {
  const { message } = registryEntry(code);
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
  registryEntry,
};
