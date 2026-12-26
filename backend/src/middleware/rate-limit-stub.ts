/**
 * In-memory rate-limit stub middleware.
 *
 * ## Per-IP limit (opt-in)
 *
 * Enabled only when `RATE_LIMIT_ENABLED=true` (default: off).
 * Uses a simple per-IP+path sliding-window counter stored in memory.
 *
 * ## Per-seller / per-invoice limits (on by default for MVP)
 *
 * - Create (`sellerCreateRateLimit`): keyed by seller public key.
 * - Verify (`invoiceVerifyRateLimit`): keyed by invoice id.
 *
 * Env overrides (shared by both seller/invoice limiters):
 * - `SELLER_RATE_LIMIT_WINDOW_MS` (default: 60000)
 * - `SELLER_RATE_LIMIT_MAX` (default: 60)
 * - `SELLER_RATE_LIMIT_ENABLED=false` disables them (default: on)
 *
 * Out of scope: Redis/Bull, production WAF.
 *
 * ## Manual smoke-test
 *
 * 1. Start the MVP server with `RATE_LIMIT_ENABLED=true`:
 *    `RATE_LIMIT_ENABLED=true npm run dev:mvp`
 *
 * 2. Send > 60 requests to the same endpoint within 1 minute:
 *    `for i in $(seq 1 65); do curl -s -o /dev/null -w "%{http_code}\n" http://localhost:3001/api/health; done`
 *
 * 3. Expect the first 60 requests to return 200 and the remaining to return
 *    429 with headers `Retry-After`, `X-RateLimit-Limit`, `X-RateLimit-Remaining`,
 *    `X-RateLimit-Reset`.
 *
 * 4. Without the flag (default) every request passes through with 200.
 */

import { Request, Response, NextFunction } from 'express';
import { extractBaseAddress, StrKey } from '@stellar/stellar-sdk';
import { isValidPublicKey } from '../utils/public-key-guard';
import { batchConfigFromEnv } from '../utils/batch-create-guard';
import { getConfig } from '../config/env';
import { BoundedMap } from '../utils/bounded-map';
import logger from '../utils/log';

// ── Types ───────────────────────────────────────────────────────────────────

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

export interface RateLimitOptions {
  /** Sliding window duration in milliseconds (default: 60_000 = 1 min). */
  windowMs?: number;
  /** Maximum requests allowed per window (default: 60). */
  maxRequests?: number;
}

// ── In-memory store ─────────────────────────────────────────────────────────

// Each entry lives until its own window ends, so a long window is never cut
// short. The cap bounds memory when many distinct clients arrive; at the cap
// expired counters go first, then the oldest.
const store = new BoundedMap<string, RateLimitEntry>(getConfig().rateLimitMaxKeys, 60_000);

/** Clears all rate-limit counters (for tests). */
export function clearRateLimitStore(): void {
  store.clear();
}

// ── Shared consume helper ───────────────────────────────────────────────────

/**
 * Charges `cost` units (default 1) against the counter for `clientKey`.
 * Returns true when allowed, false when rejected with 429. A rejected
 * request consumes nothing, so a weighted batch that does not fit leaves
 * the remaining quota usable by a smaller request (#1266).
 */
function consumeRateLimit(
  clientKey: string,
  windowMs: number,
  maxRequests: number,
  res: Response,
  cost = 1,
): boolean {
  const now = Date.now();
  let entry = store.get(clientKey);

  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + windowMs };
    store.set(clientKey, entry, entry.resetAt);
  }

  if (entry.count + cost > maxRequests) {
    const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
    logger.warn('Rate limit exceeded', { client: clientKey, count: entry.count, cost, limit: maxRequests });

    res.set('Retry-After', String(retryAfter));
    setHeaders(res, maxRequests, Math.max(0, maxRequests - entry.count), entry.resetAt);

    res.status(429).json({
      success: false,
      error: 'Too many requests. Please try again later.',
      retryAfter,
    });
    return false;
  }

  entry.count += cost;
  setHeaders(res, maxRequests, maxRequests - entry.count, entry.resetAt);
  return true;
}

function resolveSellerLimitOptions(options: RateLimitOptions = {}): {
  windowMs: number;
  maxRequests: number;
} {
  const config = getConfig();
  const windowMs = options.windowMs ?? config.sellerRateLimitWindowMs;
  const maxRequests = options.maxRequests ?? config.sellerRateLimitMax;
  return { windowMs, maxRequests };
}

function sellerLimitsEnabled(): boolean {
  return getConfig().sellerRateLimitEnabled;
}

// ── Middleware factory ───────────────────────────────────────────────────────

/**
 * Returns Express middleware that rate-limits requests per client (IP + path).
 *
 * When the limit is exceeded the middleware short-circuits with HTTP 429 and
 * sets standard rate-limit response headers.
 */
export function rateLimitStub(options: RateLimitOptions = {}) {
  const windowMs = options.windowMs ?? 60_000; // 1 minute
  const maxRequests = options.maxRequests ?? 60; // 60 requests / window

  return (req: Request, res: Response, next: NextFunction): void => {
    const clientKey =
      (req.ip ?? req.socket.remoteAddress ?? 'unknown') + '|' + req.path;

    if (!consumeRateLimit(clientKey, windowMs, maxRequests, res)) {
      return;
    }
    next();
  };
}

// ── Opt-in convenience wrapper ──────────────────────────────────────────────

/**
 * Applies `rateLimitStub` only when the `RATE_LIMIT_ENABLED` env-var is
 * `"true"`, otherwise passes every request through (no-op).  This keeps the
 * demo UX unchanged by default.
 */
export function rateLimitIfEnabled(options?: RateLimitOptions) {
  const enabled = getConfig().rateLimitEnabled;

  if (!enabled) {
    return (_req: Request, _res: Response, next: NextFunction): void => next();
  }

  logger.info('Rate limiting enabled (in-memory stub)');
  return rateLimitStub(options);
}

/**
 * Rate-limits invoice create per seller public key.
 *
 * On by default for the MVP server. Missing/invalid seller keys return 400
 * (not 429) and do not consume the seller quota.
 */
export function sellerCreateRateLimit(options: RateLimitOptions = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!sellerLimitsEnabled()) {
      next();
      return;
    }

    const sellerKey =
      typeof req.body?.sellerPublicKey === 'string'
        ? req.body.sellerPublicKey
        : undefined;
    const isMuxedAddress =
      sellerKey !== undefined && StrKey.isValidMed25519PublicKey(sellerKey);
    if (!sellerKey || (!isValidPublicKey(sellerKey) && !isMuxedAddress)) {
      res.status(400).json({
        success: false,
        error: 'sellerPublicKey is required and must be a valid Stellar public key',
      });
      return;
    }

    const { windowMs, maxRequests } = resolveSellerLimitOptions(options);
    const sellerAccount = req.sellerAccount ?? (isMuxedAddress ? extractBaseAddress(sellerKey) : sellerKey);
    const clientKey = `seller-create|${sellerAccount}`;

    if (!consumeRateLimit(clientKey, windowMs, maxRequests, res)) {
      return;
    }
    next();
  };
}

/**
 * Rate-limits batch invoice create per seller, weighted by row count
 * (#1266): a batch of N invoices costs N units of the same seller-create
 * quota a single create costs 1 of, under the same counter. The seller is
 * the session account (`req.sellerAccount`, set by the seller-session
 * middleware that runs before this one), never a key from the body.
 * Malformed bodies (no invoice array, empty, or over the batch maximum)
 * pass through unconsumed so the route can reject them with 400; the
 * oversize case in particular must not burn quota.
 */
export function sellerBatchCreateRateLimit(options: RateLimitOptions = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!sellerLimitsEnabled() || !req.sellerAccount) {
      next();
      return;
    }

    const rows = req.body?.invoices;
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > batchConfigFromEnv().maxCount) {
      next();
      return;
    }

    const { windowMs, maxRequests } = resolveSellerLimitOptions(options);
    const clientKey = `seller-create|${req.sellerAccount}`;

    if (!consumeRateLimit(clientKey, windowMs, maxRequests, res, rows.length)) {
      return;
    }
    next();
  };
}

/**
 * Rate-limits payment verify per invoice id.
 *
 * On by default for the MVP server. A limited call returns 429 with
 * Retry-After and never reaches Horizon.
 */
export function invoiceVerifyRateLimit(options: RateLimitOptions = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!sellerLimitsEnabled()) {
      next();
      return;
    }

    const invoiceId = req.params.id ?? req.params.invoiceId ?? 'unknown';
    const { windowMs, maxRequests } = resolveSellerLimitOptions(options);
    const clientKey = `invoice-verify|${invoiceId}`;

    if (!consumeRateLimit(clientKey, windowMs, maxRequests, res)) {
      return;
    }
    next();
  };
}

/**
 * Rate-limits on-demand anchor restore requests (`POST /api/anchors/:id/restore`).
 * Always active regardless of `RATE_LIMIT_ENABLED` because each restore submits
 * a fee-paying Soroban transaction from the keeper account (#1238).
 */
export function anchorRestoreRateLimit(options: RateLimitOptions = {}) {
  const windowMs = options.windowMs ?? 60_000;
  const maxRequests = options.maxRequests ?? 5;

  return (req: Request, res: Response, next: NextFunction): void => {
    const invoiceId = req.params.id ?? 'unknown';
    const caller = req.sellerAccount ?? req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const clientKey = `anchor-restore|${invoiceId}|${caller}`;

    if (!consumeRateLimit(clientKey, windowMs, maxRequests, res)) {
      return;
    }
    next();
  };
}

/**
 * Rate-limits authenticated seller administration by account, regardless of
 * which endpoint or client IP is used.
 */
export function sellerSessionRateLimit(scope: string, options: RateLimitOptions = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const sellerAccount = req.sellerAccount;
    if (!sellerAccount) {
      next();
      return;
    }

    const { windowMs, maxRequests } = resolveSellerLimitOptions(options);
    if (!consumeRateLimit(`seller-session|${scope}|${sellerAccount}`, windowMs, maxRequests, res)) {
      return;
    }
    next();
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function setHeaders(
  res: Response,
  limit: number,
  remaining: number,
  resetAt?: number,
): void {
  res.set('X-RateLimit-Limit', String(limit));
  res.set('X-RateLimit-Remaining', String(Math.max(0, remaining)));
  if (resetAt) {
    res.set('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)));
  }
}
