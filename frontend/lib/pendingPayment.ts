/**
 * Client-side persistence for signed, in-flight invoice payments (issue #1239).
 *
 * Stores the transaction hash (computed BEFORE submission), signed envelope
 * XDR, inner signed XDR (for speed-up fee bumps in #1240), and maxTime under
 * the invoice id in `sessionStorage`, with a best-effort `localStorage` mirror
 * so two tabs open on the same invoice do not submit duplicate payments.
 *
 * Every storage call is wrapped in try/catch so private/restricted browsers
 * where `sessionStorage` throws still complete the payment cleanly without
 * resume.
 */

const SESSION_PREFIX = 'quittance:pending-payment:';
const LEGACY_HASH_PREFIX = 'payflow:';
const TX_HASH_REGEX = /^[0-9a-fA-F]{64}$/;

export interface PendingPaymentRecord {
  invoiceId: string;
  /** Outer transaction hash (for fee bumps, the fee-bump hash). */
  txHash: string;
  /** Signed envelope XDR to resubmit if Horizon times out. */
  signedXdr: string;
  /** Signed inner payment XDR (allows wrapping in a speed-up fee bump). */
  innerSignedXdr?: string;
  /** Transaction expiry in unix seconds. */
  maxTime: number;
  /** Per-operation fee in stroops of the submitted transaction. */
  feePerOpStroops?: number;
  /** Number of operations in the inner transaction. */
  operationCount?: number;
  /** Whether `signedXdr` is already a FeeBumpTransaction. */
  isFeeBump?: boolean;
  /** Timestamp (ms) when the signed payment was persisted. */
  createdAt: number;
}

export function pendingPaymentStorageKey(invoiceId: string): string {
  return `${SESSION_PREFIX}${invoiceId}`;
}

function parseRecord(raw: string | null, expectedInvoiceId: string): PendingPaymentRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingPaymentRecord>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.txHash !== 'string' ||
      !TX_HASH_REGEX.test(parsed.txHash) ||
      typeof parsed.signedXdr !== 'string' ||
      parsed.signedXdr.length === 0 ||
      typeof parsed.maxTime !== 'number' ||
      !Number.isFinite(parsed.maxTime)
    ) {
      return null;
    }
    return {
      invoiceId: typeof parsed.invoiceId === 'string' ? parsed.invoiceId : expectedInvoiceId,
      txHash: parsed.txHash,
      signedXdr: parsed.signedXdr,
      ...(typeof parsed.innerSignedXdr === 'string' ? { innerSignedXdr: parsed.innerSignedXdr } : {}),
      maxTime: parsed.maxTime,
      ...(typeof parsed.feePerOpStroops === 'number' ? { feePerOpStroops: parsed.feePerOpStroops } : {}),
      ...(typeof parsed.operationCount === 'number' ? { operationCount: parsed.operationCount } : {}),
      ...(typeof parsed.isFeeBump === 'boolean' ? { isFeeBump: parsed.isFeeBump } : {}),
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function savePendingPayment(record: PendingPaymentRecord): boolean {
  if (typeof window === 'undefined') return false;
  const key = pendingPaymentStorageKey(record.invoiceId);
  const serialized = JSON.stringify(record);
  let saved = false;
  try {
    window.sessionStorage.setItem(key, serialized);
    window.sessionStorage.setItem(`${LEGACY_HASH_PREFIX}${record.invoiceId}`, record.txHash);
    saved = true;
  } catch {
    // Private browsing or quota errors must not block payment submission.
  }
  try {
    window.localStorage.setItem(key, serialized);
  } catch {
    // Ignore localStorage unavailability.
  }
  return saved;
}

export function loadPendingPayment(invoiceId: string): PendingPaymentRecord | null {
  if (typeof window === 'undefined' || !invoiceId) return null;
  const key = pendingPaymentStorageKey(invoiceId);
  try {
    const fromSession = parseRecord(window.sessionStorage.getItem(key), invoiceId);
    if (fromSession) return fromSession;
  } catch {
    // sessionStorage unavailable
  }
  try {
    const fromLocal = parseRecord(window.localStorage.getItem(key), invoiceId);
    if (fromLocal) return fromLocal;
  } catch {
    // localStorage unavailable
  }
  return null;
}

export function clearPendingPayment(invoiceId: string): void {
  if (typeof window === 'undefined' || !invoiceId) return;
  const key = pendingPaymentStorageKey(invoiceId);
  try {
    window.sessionStorage.removeItem(key);
    window.sessionStorage.removeItem(`${LEGACY_HASH_PREFIX}${invoiceId}`);
  } catch {
    // Ignore storage unavailability.
  }
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage unavailability.
  }
}

let activeInvoiceId: string | undefined;

export function getActivePaymentInvoiceId(): string | undefined {
  return activeInvoiceId;
}

export async function withActivePaymentInvoiceId<T>(
  invoiceId: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = activeInvoiceId;
  activeInvoiceId = invoiceId;
  try {
    return await fn();
  } finally {
    activeInvoiceId = previous;
  }
}
