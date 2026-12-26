/**
 * Idempotency-Key support for invoice create (MVP, in-memory).
 *
 * A key is scoped to the seller that sent it: the same seller with the same
 * key gets the original invoice back, while another seller using the same key
 * is treated as an unrelated request. Only successful creates are recorded, so
 * a request that failed (for example with a 400) can be retried with the same
 * key and still creates exactly once. Concurrent requests with the same scope
 * share one in-flight create instead of racing to write two invoices.
 */

import { normalizeStroops } from './amount-compare';
import { NATIVE_ASSET_CODE, normalizeAssetCode } from './asset-helpers';
import { BoundedMap } from './bounded-map';
import { getConfig } from '../config/env';

export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

/** How long a completed key is remembered (default: 24 hours). */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export type IdempotencyKeyParseResult =
  | { ok: true; key?: string }
  | { ok: false; error: string };

/** Request fields that must match when an Idempotency-Key is replayed. */
export interface IdempotencyPayload {
  amount: bigint | number | string;
  assetCode?: string | null;
  assetIssuer?: string | null;
  payees?: Array<{ address: string; bps: number }> | null;
  feeSponsorshipEnabled?: boolean;
}

/** Error thrown when an Idempotency-Key is reused with different invoice terms. */
export class IdempotencyConflictError extends Error {
  public readonly code = 'IDEMPOTENCY_KEY_REUSED' as const;
  public readonly status = 409 as const;

  constructor(
    message = 'Idempotency-Key was already used with different invoice terms.',
  ) {
    super(message);
    this.name = 'IdempotencyConflictError';
  }
}

/**
 * Builds a canonical fingerprint for the monetary parameters of an invoice
 * create request (exact stroops, normalized asset code, and issuer for credit
 * assets) so formatting differences like `1.5` vs `1.50` match while any
 * amount or asset change is rejected.
 */
export function buildIdempotencyFingerprint(payload: IdempotencyPayload): string {
  const stroops = normalizeStroops(payload.amount).toString();
  const assetCode = normalizeAssetCode(payload.assetCode);
  const assetIssuer =
    assetCode === NATIVE_ASSET_CODE ? '' : (payload.assetIssuer ?? '').trim();
  const sponsored = payload.feeSponsorshipEnabled === true ? '|fee-sponsored' : '';
  const base = `${stroops}|${assetCode}|${assetIssuer}${sponsored}`;
  if (!payload.payees || payload.payees.length === 0) return base;
  const payees = payload.payees
    .map((payee) => `${payee.address}:${payee.bps}`)
    .sort()
    .join(',');
  return `${base}|${payees}`;
}

/**
 * Validates the raw header value. A missing header is allowed (no key);
 * an empty key or one longer than 128 characters is rejected.
 */
export function parseIdempotencyKey(raw: unknown): IdempotencyKeyParseResult {
  if (raw === undefined) {
    return { ok: true };
  }

  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, error: `${IDEMPOTENCY_KEY_HEADER} must be a non-empty string` };
  }

  if (raw.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    return {
      ok: false,
      error: `${IDEMPOTENCY_KEY_HEADER} must be at most ${IDEMPOTENCY_KEY_MAX_LENGTH} characters`,
    };
  }

  return { ok: true, key: raw };
}

interface CompletedEntry {
  invoiceId: string;
  /** Set instead of a single id for batch creates (#1266). */
  invoiceIds?: string[];
  expiresAt: number;
  fingerprint?: string;
}

interface InFlightEntry {
  promise: Promise<{ id: string } | Array<{ id: string }>>;
  fingerprint?: string;
}

// Completed keys are bounded so many distinct keys cannot grow memory without
// limit; each lives until its own TTL and, at the cap, the oldest goes first.
// In-flight entries stay in a plain Map: evicting one would let a retry
// create a second invoice. They are removed as soon as the create settles.
const completed = new BoundedMap<string, CompletedEntry>(getConfig().idempotencyMaxKeys, DEFAULT_TTL_MS);
const inFlight = new Map<string, InFlightEntry>();

function scopeOf(sellerPublicKey: string, key: string): string {
  return JSON.stringify([sellerPublicKey, key]);
}


/** Clears every remembered key (for tests). */
export function clearIdempotencyStore(): void {
  completed.clear();
  inFlight.clear();
}

/**
 * Runs `create` at most once per (seller, key). A replay resolves the stored
 * invoice through `lookup`; if it no longer exists the key is forgotten and a
 * new invoice is created. When `fingerprint` is provided, reusing the same key
 * with a different amount or asset throws `IdempotencyConflictError` without
 * modifying the original invoice.
 */
export async function createOnce<T extends { id: string }>(
  sellerPublicKey: string,
  key: string,
  lookup: (invoiceId: string) => Promise<T | null | undefined>,
  create: () => Promise<T>,
  ttlMs: number = DEFAULT_TTL_MS,
  fingerprint?: string,
): Promise<{ invoice: T; replayed: boolean }> {
  const scope = scopeOf(sellerPublicKey, key);
  const done = completed.get(scope);
  if (done) {
    const existing = await lookup(done.invoiceId);
    if (existing) {
      if (
        fingerprint !== undefined &&
        done.fingerprint !== undefined &&
        done.fingerprint !== fingerprint
      ) {
        throw new IdempotencyConflictError();
      }
      return { invoice: existing, replayed: true };
    }
    completed.delete(scope);
  }

  const pending = inFlight.get(scope);
  if (pending) {
    if (
      fingerprint !== undefined &&
      pending.fingerprint !== undefined &&
      pending.fingerprint !== fingerprint
    ) {
      throw new IdempotencyConflictError();
    }
    try {
      return { invoice: (await pending.promise) as T, replayed: true };
    } catch {
      // The first attempt failed and recorded nothing; start over so exactly
      // one of the waiting retries performs the create.
      return createOnce(sellerPublicKey, key, lookup, create, ttlMs, fingerprint);
    }
  }

  const attempt = create();
  inFlight.set(scope, { promise: attempt, fingerprint });
  try {
    const invoice = await attempt;
    const expiresAt = Date.now() + ttlMs;
    completed.set(scope, { invoiceId: invoice.id, expiresAt, fingerprint }, expiresAt);
    return { invoice, replayed: false };
  } finally {
    inFlight.delete(scope);
  }
}

/**
 * Canonical fingerprint of a whole batch: one monetary fingerprint per row
 * (see `buildIdempotencyFingerprint`) plus the row fields that change what
 * the created invoice says. Any difference — including a batch that only
 * partially overlaps the original — is a different fingerprint, so reusing
 * the key is a conflict rather than a partial replay.
 */
export function buildBatchIdempotencyFingerprint(
  rows: Array<
    IdempotencyPayload & {
      sellerPublicKey?: string;
      memo?: string;
      customerName?: string;
      customerEmail?: string;
      description?: string;
      sellerName?: string;
      sellerEmail?: string;
      expiresInDays?: number;
      expiresAt?: string;
      lineItems?: unknown;
    }
  >,
): string {
  return JSON.stringify(
    rows.map((row) => [
      buildIdempotencyFingerprint(row),
      row.sellerPublicKey ?? '',
      row.memo ?? '',
      row.customerName ?? '',
      row.customerEmail ?? '',
      row.description ?? '',
      row.sellerName ?? '',
      row.sellerEmail ?? '',
      row.expiresInDays ?? '',
      row.expiresAt ?? '',
      row.lineItems ?? null,
    ]),
  );
}

/**
 * Batch form of `createOnce` (#1266): runs `create` at most once per
 * (seller, key) and replays the whole created set, in input order, on a
 * retry with the same fingerprint. A different fingerprint under the same
 * key — even a partially overlapping batch — throws
 * `IdempotencyConflictError` and creates nothing. Batch keys are scoped
 * separately from single-create keys, so the same key string can be used
 * once for a single invoice and once for a batch.
 */
export async function createBatchOnce<T extends { id: string }>(
  sellerPublicKey: string,
  key: string,
  lookup: (invoiceId: string) => Promise<T | null | undefined>,
  create: () => Promise<T[]>,
  ttlMs: number = DEFAULT_TTL_MS,
  fingerprint?: string,
): Promise<{ invoices: T[]; replayed: boolean }> {
  const scope = scopeOf(sellerPublicKey, `batch:${key}`);

  const done = completed.get(scope);
  if (done?.invoiceIds) {
    if (
      fingerprint !== undefined &&
      done.fingerprint !== undefined &&
      done.fingerprint !== fingerprint
    ) {
      throw new IdempotencyConflictError(
        'Idempotency-Key was already used with a different batch of invoices.',
      );
    }
    const existing: T[] = [];
    for (const invoiceId of done.invoiceIds) {
      const invoice = await lookup(invoiceId);
      if (!invoice) break;
      existing.push(invoice);
    }
    if (existing.length === done.invoiceIds.length) {
      return { invoices: existing, replayed: true };
    }
    completed.delete(scope);
  }

  const pending = inFlight.get(scope);
  if (pending) {
    if (
      fingerprint !== undefined &&
      pending.fingerprint !== undefined &&
      pending.fingerprint !== fingerprint
    ) {
      throw new IdempotencyConflictError(
        'Idempotency-Key was already used with a different batch of invoices.',
      );
    }
    try {
      return { invoices: (await pending.promise) as T[], replayed: true };
    } catch {
      return createBatchOnce(sellerPublicKey, key, lookup, create, ttlMs, fingerprint);
    }
  }

  const attempt = create();
  inFlight.set(scope, { promise: attempt, fingerprint });
  try {
    const invoices = await attempt;
    const expiresAt = Date.now() + ttlMs;
    completed.set(
      scope,
      {
        invoiceId: invoices[0]?.id ?? '',
        invoiceIds: invoices.map((invoice) => invoice.id),
        expiresAt,
        fingerprint,
      },
      expiresAt,
    );
    return { invoices, replayed: false };
  } finally {
    inFlight.delete(scope);
  }
}
