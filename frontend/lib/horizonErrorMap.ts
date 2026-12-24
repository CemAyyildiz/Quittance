/**
 * horizonErrorMap
 *
 * Maps common Horizon (Stellar API) error codes to short, human-readable
 * English messages so the UI can show something clearer than a raw
 * `result_code` string.
 *
 * This is a **pure, additive helper**. It is intentionally not wired into the
 * pay or export hot paths — callers opt in by passing a code (or a raw Horizon
 * error object) and rendering the returned message however they like.
 *
 * Horizon reports failures in two overlapping shapes:
 *
 * 1. Transaction-level result codes, e.g. `tx_failed`, `tx_bad_seq`.
 * 2. Operation-level result codes, e.g. `op_underfunded`, `op_no_trust`,
 *    nested under `extras.result_codes.operations`.
 *
 * We cover the codes that a freelancer-invoicing flow realistically hits.
 * Unknown codes fall back to a safe generic message instead of throwing.
 */

import { formatMessage, type Locale } from './i18n/format';
import type { MessageDescriptor, MessageKey } from './i18n/en';

/** A resolved, user-facing error message. */
export interface HorizonErrorMessage {
  /** The normalized code we matched on (e.g. `op_underfunded`). */
  code: string;
  /** Catalog descriptor formatted at the edge (#1267). */
  descriptor: MessageDescriptor;
  /** Short English sentence safe to show to an end user. */
  message: string;
  /** Whether this code was recognized (`false` means the fallback was used). */
  known: boolean;
}

/**
 * Known Horizon result codes → English messages.
 *
 * Keep entries short and non-technical; the code itself is preserved on the
 * returned object for anyone who wants to log the raw value.
 */
const HORIZON_ERROR_KEYS: Readonly<Record<string, MessageKey>> = {
  tx_failed: 'errors.horizon.tx_failed',
  tx_too_early: 'errors.horizon.tx_too_early',
  tx_too_late: 'errors.horizon.tx_too_late',
  tx_missing_operation: 'errors.horizon.tx_missing_operation',
  tx_bad_seq: 'errors.horizon.tx_bad_seq',
  tx_bad_auth: 'errors.horizon.tx_bad_auth',
  tx_insufficient_balance: 'errors.horizon.tx_insufficient_balance',
  tx_no_source_account: 'errors.horizon.tx_no_source_account',
  tx_insufficient_fee: 'errors.horizon.tx_insufficient_fee',
  tx_bad_auth_extra: 'errors.horizon.tx_bad_auth_extra',
  tx_internal_error: 'errors.horizon.tx_internal_error',
  op_underfunded: 'errors.horizon.op_underfunded',
  op_no_trust: 'errors.horizon.op_no_trust',
  op_no_destination: 'errors.horizon.op_no_destination',
  op_line_full: 'errors.horizon.op_line_full',
  op_not_authorized: 'errors.horizon.op_not_authorized',
  op_low_reserve: 'errors.horizon.op_low_reserve',
  op_malformed: 'errors.horizon.op_malformed',
  not_found: 'errors.horizon.not_found',
  rate_limit_exceeded: 'errors.horizon.rate_limit_exceeded',
  timeout: 'errors.horizon.timeout',
  bad_request: 'errors.horizon.bad_request',
  server_error: 'errors.horizon.server_error',
};

/** Message used when a code is missing or not recognized. */
const FALLBACK_KEY: MessageKey = 'errors.horizon.fallback';

/** Code reported when the caller provides no usable input. */
const UNKNOWN_CODE = 'unknown';

/**
 * Normalize an incoming code to the lookup form: trimmed and lower-cased.
 * Returns an empty string for anything that is not a non-empty string.
 */
function normalizeCode(code: unknown): string {
  if (typeof code !== 'string') return '';
  return code.trim().toLowerCase();
}

/**
 * Resolve a Horizon error code to an English message.
 *
 * Accepts the raw code string (case-insensitive, surrounding whitespace
 * tolerated). Invalid input — `null`, `undefined`, non-strings, or an empty
 * string — resolves to the generic fallback message and `known: false`.
 *
 * @example
 * mapHorizonError('op_underfunded').message
 * // "The sending account does not have enough balance for this payment."
 *
 * @example
 * mapHorizonError('  TX_BAD_SEQ ').code // "tx_bad_seq"
 *
 * @example
 * mapHorizonError(undefined).known // false
 */
export function mapHorizonError(code: unknown, locale: Locale = 'en'): HorizonErrorMessage {
  const normalized = normalizeCode(code);

  if (normalized === '') {
    return { code: UNKNOWN_CODE, descriptor: { key: FALLBACK_KEY }, message: formatMessage(FALLBACK_KEY, {}, locale), known: false };
  }

  const key = HORIZON_ERROR_KEYS[normalized];
  if (key === undefined) {
    return { code: normalized, descriptor: { key: FALLBACK_KEY }, message: formatMessage(FALLBACK_KEY, {}, locale), known: false };
  }
  return { code: normalized, descriptor: { key }, message: formatMessage(key, {}, locale), known: true };
}

/**
 * Convenience wrapper that returns just the English message string.
 * Useful for callers that only need text and do not care whether the code
 * was recognized.
 *
 * @example
 * horizonErrorMessage('op_no_trust')
 * // "The destination account has no trustline for this asset."
 */
export function horizonErrorMessage(code: unknown, locale: Locale = 'en'): string {
  return mapHorizonError(code, locale).message;
}

/**
 * Best-effort extraction of a Horizon result code from a raw error object,
 * such as the shape thrown by the Stellar SDK / axios.
 *
 * It looks, in order, at:
 * - `extras.result_codes.operations[0]` (first operation-level code),
 * - `extras.result_codes.transaction` (transaction-level code).
 *
 * Returns `null` when no code can be found, so the caller can decide whether
 * to fall back to a different message.
 *
 * @example
 * extractHorizonCode({ extras: { result_codes: { operations: ['op_no_trust'] } } })
 * // "op_no_trust"
 */
export function extractHorizonCode(error: unknown): string | null {
  if (error === null || typeof error !== 'object') return null;

  // Peel `response.data` (axios) if present, otherwise use the object itself.
  const candidate =
    (error as Record<string, unknown>).extras !== undefined
      ? (error as Record<string, unknown>)
      : ((error as { response?: { data?: unknown } }).response?.data ?? error);

  const extras = (candidate as { extras?: unknown }).extras;
  if (extras === null || typeof extras !== 'object') return null;

  const resultCodes = (extras as { result_codes?: unknown }).result_codes;
  if (resultCodes === null || typeof resultCodes !== 'object') return null;

  const operations = (resultCodes as { operations?: unknown }).operations;
  if (Array.isArray(operations)) {
    const first = operations.find(
      (op) => typeof op === 'string' && op.trim() !== '',
    );
    if (typeof first === 'string') return first;
  }

  const transaction = (resultCodes as { transaction?: unknown }).transaction;
  if (typeof transaction === 'string' && transaction.trim() !== '') {
    return transaction;
  }

  return null;
}

export default mapHorizonError;
