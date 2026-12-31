/**
 * Store-backed rate limiter.
 *
 * Policies are declared per route class:
 * - auth challenge / token: per client
 * - invoice create: per authenticated seller account and per client
 * - invoice verify / sponsor: per client and per invoice (both must pass; a
 *   single client cannot lock an invoice for other payers)
 * - anonymous reads: per client and path
 * - email send: per seller account and per client
 * - anchor restore: per invoice and client (always on, #1238)
 *
 * The limits that existed before the store was introduced keep their values:
 * `SELLER_RATE_LIMIT_MAX` per `SELLER_RATE_LIMIT_WINDOW_MS` for create, verify
 * (now per client) and seller sessions, 60/min for the opt-in global limiter
 * (`RATE_LIMIT_ENABLED=true`), 5/min for anchor restore.
 * `SELLER_RATE_LIMIT_ENABLED=false` still switches off the create, verify,
 * email and anonymous-read policies.
 *
 * `REDIS_URL` selects the Redis sliding-window store (one atomic Lua script).
 * Without it every counter lives in memory and importing this module opens no
 * Redis connection. Responses carry RateLimit-Limit, RateLimit-Remaining,
 * RateLimit-Reset and (on 429) Retry-After headers, plus the legacy X- names.
 */
import { Request, Response, NextFunction } from 'express';
import { extractBaseAddress, StrKey } from '@stellar/stellar-sdk';
import { isValidPublicKey } from '../utils/public-key-guard';
import { getConfig } from '../config/env';
import { batchConfigFromEnv } from '../utils/batch-create-guard';
import { BoundedMap } from '../utils/bounded-map';
import logger from '../utils/log';

// ── Types ───────────────────────────────────────────────────────────────────

export interface RateLimitIncrementResult {
  count: number;
  resetAt: number;
  /** True when the backing store failed and the failure policy allowed the request. */
  unavailable?: boolean;
}

export interface RateLimitIncrementOptions {
  /** Units charged by this request (default 1); weighted batches pass row count. */
  cost?: number;
  /** When set, a request that would exceed the limit is rejected without consuming. */
  limit?: number;
}

export interface RateLimitStore {
  increment(
    key: string,
    windowMs: number,
    options?: RateLimitIncrementOptions,
  ): RateLimitIncrementResult | Promise<RateLimitIncrementResult>;
  clear?(): void;
}

export interface RateLimitOptions {
  /** Sliding window duration in milliseconds (default: 60_000 = 1 min). */
  windowMs?: number;
  /** Maximum requests allowed per window (default: 60). */
  maxRequests?: number;
  /** Optional per-client cap for policies that also key by account/invoice. */
  perClientMaxRequests?: number;
  /** Optional per-invoice cap for verify policies. */
  perInvoiceMaxRequests?: number;
  /** Override the store (tests). */
  store?: RateLimitStore;
  keyPrefix?: string;
  /** Whether to allow or deny requests when the store is unreachable. */
  failurePolicy?: 'allow' | 'deny';
}

export class RateLimitStoreUnavailableError extends Error {
  constructor(message = 'Rate limit store is unavailable') {
    super(message);
    this.name = 'RateLimitStoreUnavailableError';
  }
}

// ── In-memory sliding-window store ──────────────────────────────────────────

export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly entries: BoundedMap<string, number[]>;

  constructor(maxKeys: number = getConfig().rateLimitMaxKeys, private readonly now: () => number = () => Date.now()) {
    this.entries = new BoundedMap<string, number[]>(maxKeys, 60_000, () => this.now());
  }

  increment(
    key: string,
    windowMs: number,
    options: RateLimitIncrementOptions = {},
  ): RateLimitIncrementResult {
    const now = this.now();
    const cutoff = now - windowMs;
    const cost = Math.max(1, Math.trunc(options.cost ?? 1));
    const timestamps = (this.entries.get(key) ?? []).filter((time) => time > cutoff);
    const nextCount = timestamps.length + cost;
    // A weighted request that does not fit consumes nothing.
    if (options.limit !== undefined && nextCount > options.limit) {
      return { count: nextCount, resetAt: now + windowMs };
    }
    for (let i = 0; i < cost; i += 1) timestamps.push(now);
    // Bound a single key's history so a flood cannot grow memory without limit.
    if (timestamps.length > 100_000) timestamps.splice(0, timestamps.length - 100_000);
    this.entries.set(key, timestamps, now + windowMs);
    return { count: timestamps.length, resetAt: now + windowMs };
  }

  clear(): void {
    this.entries.clear();
  }
}

// ── Redis sliding-window store ──────────────────────────────────────────────

export interface RedisLikeClient {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

/** Atomic sliding window: prune old entries, add this request, return the count. */
export const REDIS_SLIDING_WINDOW_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local member = ARGV[3]
local cost = tonumber(ARGV[4]) or 1
local limit = tonumber(ARGV[5]) or 0
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local current = redis.call('ZCARD', key)
if limit > 0 and current + cost > limit then
  return current + cost
end
for offset = 0, cost - 1 do
  redis.call('ZADD', key, now, member .. ':' .. offset)
end
redis.call('PEXPIRE', key, window)
return current + cost
`;

export interface RedisRateLimitStoreOptions {
  failurePolicy?: 'allow' | 'deny';
  errorLogIntervalMs?: number;
  onError?: (message: string, meta: Record<string, unknown>) => void;
  now?: () => number;
}

let redisMemberCounter = 0;

export class RedisRateLimitStore implements RateLimitStore {
  private lastErrorLogAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly client: RedisLikeClient,
    private readonly options: RedisRateLimitStoreOptions = {},
  ) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private logErrorOnce(error: unknown, now: number): void {
    const interval = this.options.errorLogIntervalMs ?? getConfig().rateLimitRedisLogIntervalMs;
    if (now - this.lastErrorLogAt < interval) return;
    this.lastErrorLogAt = now;
    const message = 'Rate limit Redis store unavailable';
    const meta = { err: error instanceof Error ? error.message : String(error) };
    if (this.options.onError) this.options.onError(message, meta);
    else logger.error(message, meta as any);
  }

  async increment(
    key: string,
    windowMs: number,
    options: RateLimitIncrementOptions = {},
  ): Promise<RateLimitIncrementResult> {
    const now = this.now();
    redisMemberCounter += 1;
    const member = `${now}:${redisMemberCounter}:${Math.random().toString(36).slice(2, 10)}`;
    const cost = Math.max(1, Math.trunc(options.cost ?? 1));
    try {
      const result = await this.client.eval(
        REDIS_SLIDING_WINDOW_SCRIPT,
        1,
        key,
        String(now),
        String(windowMs),
        member,
        String(cost),
        String(options.limit ?? 0),
      );
      const raw = Array.isArray(result) ? result[0] : result;
      const count = Number(raw);
      return { count: Number.isFinite(count) ? count : 0, resetAt: now + windowMs };
    } catch (error) {
      this.logErrorOnce(error, now);
      const policy = this.options.failurePolicy ?? getConfig().rateLimitRedisFailurePolicy;
      if (policy === 'allow') {
        return { count: 0, resetAt: now + windowMs, unavailable: true };
      }
      throw new RateLimitStoreUnavailableError();
    }
  }
}

// ── Store selection ─────────────────────────────────────────────────────────

let memoryStore: InMemoryRateLimitStore | null = null;
let redisStoreCache: { url: string; store: RedisRateLimitStore; client: { disconnect(): void } } | null = null;
let storeOverride: RateLimitStore | null = null;

export function setRateLimitStore(store: RateLimitStore | null): void {
  storeOverride = store;
  if (store && store.clear) store.clear();
}

export const setRateLimitStoreForTests = setRateLimitStore;

export function getRateLimitStore(): RateLimitStore {
  if (storeOverride) return storeOverride;
  const config = getConfig();
  if (config.redisUrl) {
    if (!redisStoreCache || redisStoreCache.url !== config.redisUrl) {
      redisStoreCache?.client.disconnect();
      // Lazy require keeps Redis out of the import path when it is not configured.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const Redis = require('ioredis');
      const client = new Redis(config.redisUrl, {
        enableOfflineQueue: true,
        connectTimeout: 1000,
        maxRetriesPerRequest: 1,
        retryStrategy(times: number) {
          return Math.min(times * 50, 2000);
        },
      });
      let lastErrorLogAt = Number.NEGATIVE_INFINITY;
      client.on('error', (err: Error) => {
        const now = Date.now();
        if (now - lastErrorLogAt < config.rateLimitRedisLogIntervalMs) return;
        lastErrorLogAt = now;
        logger.error('Redis rate limit client error', { err: err instanceof Error ? err.message : String(err) });
      });
      const store = new RedisRateLimitStore(client as unknown as RedisLikeClient, {
        failurePolicy: config.rateLimitRedisFailurePolicy,
        errorLogIntervalMs: config.rateLimitRedisLogIntervalMs,
      });
      redisStoreCache = { url: config.redisUrl, store, client: client as { disconnect(): void } };
      return store;
    }
    return redisStoreCache.store;
  }
  if (!memoryStore) memoryStore = new InMemoryRateLimitStore(config.rateLimitMaxKeys);
  return memoryStore;
}

/** Clears all in-memory rate-limit counters (for tests). */
export function clearRateLimitStore(): void {
  memoryStore?.clear();
  storeOverride?.clear?.();
}

// ── Client keys ─────────────────────────────────────────────────────────────

/** IPv4 as-is; IPv6 reduced to its /64 prefix so one client cannot rotate hosts. */
export function rateLimitClientAddress(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const address = ip.split('%')[0].toLowerCase();
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (v4) return v4[1];
  if (!address.includes(':')) return address;
  const [head, tail] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined
    ? left
    : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((group) => (parseInt(group, 16) || 0).toString(16)).join(':')}::/64`;
}

function clientKeyFromRequest(req: Request): string {
  const ip = req.ip ?? (req.socket as any)?.remoteAddress;
  return rateLimitClientAddress(ip);
}

function isPlatformProbePath(path: string): boolean {
  return path === '/api/health' || path.startsWith('/api/health/');
}

// ── Headers and responses ───────────────────────────────────────────────────

function setHeaders(res: Response, limit: number, remaining: number, resetAt?: number): void {
  const remainingText = String(Math.max(0, remaining));
  res.set('RateLimit-Limit', String(limit));
  res.set('RateLimit-Remaining', remainingText);
  // Legacy headers kept for one release.
  res.set('X-RateLimit-Limit', String(limit));
  res.set('X-RateLimit-Remaining', remainingText);
  if (resetAt) {
    const resetText = String(Math.ceil(resetAt / 1000));
    res.set('RateLimit-Reset', resetText);
    res.set('X-RateLimit-Reset', resetText);
  }
}

interface LimitBucket {
  key: string;
  limit: number;
  code: string;
  /** Units charged by this request (default 1). */
  cost?: number;
}

function rejectTooMany(
  res: Response,
  bucket: LimitBucket,
  result: RateLimitIncrementResult,
  now: number,
): false {
  const retryAfter = Math.max(1, Math.ceil((result.resetAt - now) / 1000));
  logger.warn('Rate limit exceeded', { client: bucket.key, count: result.count, limit: bucket.limit });
  res.set('Retry-After', String(retryAfter));
  setHeaders(res, bucket.limit, 0, result.resetAt);
  res.status(429).json({
    success: false,
    code: bucket.code,
    error: 'Too many requests. Please try again later.',
    retryAfter,
  });
  return false;
}

function rejectStoreUnavailable(res: Response): false {
  res.status(503).json({
    success: false,
    code: 'RATE_LIMIT_UNAVAILABLE',
    error: 'Rate limiting is temporarily unavailable.',
  });
  return false;
}

function evaluateBucket(
  res: Response,
  bucket: LimitBucket,
  result: RateLimitIncrementResult,
  now: number,
  failurePolicy: 'allow' | 'deny',
): boolean {
  if (result.unavailable) {
    if (failurePolicy === 'deny') return rejectStoreUnavailable(res);
    setHeaders(res, bucket.limit, bucket.limit, result.resetAt);
    return true;
  }
  const remaining = bucket.limit - result.count;
  if (result.count > bucket.limit) {
    return rejectTooMany(res, bucket, result, now);
  }
  setHeaders(res, bucket.limit, remaining, result.resetAt);
  return true;
}

function isPromiseLike(value: unknown): value is Promise<RateLimitIncrementResult> {
  return Boolean(value && typeof (value as PromiseLike<unknown>).then === 'function');
}

function enforceBuckets(
  req: Request,
  res: Response,
  next: NextFunction,
  store: RateLimitStore,
  buckets: LimitBucket[],
  windowMs: number,
  failurePolicy: 'allow' | 'deny',
): void {
  const handleError = (error: unknown) => {
    if (error instanceof RateLimitStoreUnavailableError) {
      rejectStoreUnavailable(res);
      return;
    }
    if (failurePolicy === 'deny') {
      logger.warn('Rate limit check failed; denying request', { err: error });
      rejectStoreUnavailable(res);
      return;
    }
    logger.warn('Rate limit check failed; allowing request', { err: error });
    next();
  };

  const run = (index: number): void => {
    if (index >= buckets.length) {
      next();
      return;
    }
    const bucket = buckets[index];
    let result: RateLimitIncrementResult | Promise<RateLimitIncrementResult>;
    try {
      result = store.increment(bucket.key, windowMs, {
        ...(bucket.cost !== undefined ? { cost: bucket.cost } : {}),
        limit: bucket.limit,
      });
    } catch (error) {
      handleError(error);
      return;
    }
    if (isPromiseLike(result)) {
      result.then(
        (resolved) => {
          if (evaluateBucket(res, bucket, resolved, Date.now(), failurePolicy)) run(index + 1);
        },
        handleError,
      );
      return;
    }
    if (evaluateBucket(res, bucket, result, Date.now(), failurePolicy)) run(index + 1);
  };

  run(0);
}

// ── Middleware factories ────────────────────────────────────────────────────

function resolveWindowAndMax(options: RateLimitOptions, defaults: { windowMs: number; maxRequests: number }) {
  return {
    windowMs: options.windowMs ?? defaults.windowMs,
    maxRequests: options.maxRequests ?? defaults.maxRequests,
  };
}

/**
 * Generic per-client + path limiter (legacy export kept as a thin wrapper).
 * Respects the proxy-aware `req.ip`, so a spoofed X-Forwarded-For is ignored
 * unless the direct peer is a trusted proxy.
 */
export function rateLimitStub(options: RateLimitOptions = {}) {
  const { windowMs, maxRequests } = resolveWindowAndMax(options, { windowMs: 60_000, maxRequests: 60 });
  const prefix = options.keyPrefix ?? 'client';

  return (req: Request, res: Response, next: NextFunction): void => {
    if ((options.keyPrefix ?? 'client') === 'client' && isPlatformProbePath(req.path)) {
      next();
      return;
    }
    const client = clientKeyFromRequest(req);
    const buckets: LimitBucket[] = [{
      key: `${prefix}|${client}|${req.path}`,
      limit: maxRequests,
      code: 'RATE_LIMITED',
    }];
    enforceBuckets(
      req, res, next,
      options.store ?? getRateLimitStore(),
      buckets,
      windowMs,
      options.failurePolicy ?? getConfig().rateLimitRedisFailurePolicy,
    );
  };
}

/**
 * Applies global per-client limiting only when `RATE_LIMIT_ENABLED=true`.
 */
export function rateLimitIfEnabled(options?: RateLimitOptions) {
  const enabled = getConfig().rateLimitEnabled;

  if (!enabled) {
    return (_req: Request, _res: Response, next: NextFunction): void => next();
  }

  logger.info('Rate limiting enabled');
  return rateLimitStub(options);
}

function sellerLimitsEnabled(): boolean {
  return getConfig().sellerRateLimitEnabled;
}

function resolveSellerLimitOptions(options: RateLimitOptions = {}): {
  windowMs: number;
  maxRequests: number;
} {
  const config = getConfig();
  return {
    windowMs: options.windowMs ?? config.sellerRateLimitWindowMs,
    maxRequests: options.maxRequests ?? config.sellerRateLimitMax,
  };
}

/**
 * Rate-limits invoice create per authenticated seller account AND per client.
 * Missing/invalid seller keys return 400 (not 429) and consume no quota.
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
    const client = clientKeyFromRequest(req);
    const perClientMax = options.perClientMaxRequests ?? maxRequests * 4;
    const buckets: LimitBucket[] = [
      { key: `seller-create|${sellerAccount}`, limit: maxRequests, code: 'SELLER_RATE_LIMITED' },
      { key: `seller-create-client|${client}`, limit: perClientMax, code: 'CLIENT_RATE_LIMITED' },
    ];
    enforceBuckets(
      req, res, next,
      options.store ?? getRateLimitStore(),
      buckets,
      windowMs,
      options.failurePolicy ?? getConfig().rateLimitRedisFailurePolicy,
    );
  };
}

/**
 * Rate-limits batch invoice create per seller, weighted by row count (#1266).
 * A batch of N rows costs N units of the same seller-create quota as a single
 * create. Malformed or oversize bodies pass through for the route to reject.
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
    enforceBuckets(
      req, res, next,
      options.store ?? getRateLimitStore(),
      [{
        key: `seller-create|${req.sellerAccount}`,
        limit: maxRequests,
        code: 'SELLER_RATE_LIMITED',
        cost: rows.length,
      }],
      windowMs,
      options.failurePolicy ?? getConfig().rateLimitRedisFailurePolicy,
    );
  };
}

/**
 * Rate-limits invoice verify per client AND per invoice. Both buckets must
 * pass. The per-invoice bucket is sized independently (default 4x the client
 * bucket or INVOICE_VERIFY_RATE_LIMIT_MAX) so one client exhausting its own
 * quota cannot lock an invoice for other payers. The two limits reject with
 * different `code` values.
 */
export function invoiceVerifyRateLimit(options: RateLimitOptions = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!sellerLimitsEnabled()) {
      next();
      return;
    }

    const config = getConfig();
    const windowMs = options.windowMs ?? config.sellerRateLimitWindowMs;
    const perClientMax = options.perClientMaxRequests ?? options.maxRequests ?? config.sellerRateLimitMax;
    const perInvoiceMax =
      options.perInvoiceMaxRequests ??
      (options.maxRequests !== undefined
        ? Math.max(options.maxRequests * 4, config.invoiceVerifyRateLimitMax)
        : config.invoiceVerifyRateLimitMax);
    const invoiceId = req.params.id ?? req.params.invoiceId ?? 'unknown';
    const client = clientKeyFromRequest(req);
    const buckets: LimitBucket[] = [
      { key: `invoice-verify-client|${client}`, limit: perClientMax, code: 'CLIENT_RATE_LIMITED' },
      { key: `invoice-verify-invoice|${invoiceId}`, limit: perInvoiceMax, code: 'INVOICE_VERIFY_RATE_LIMITED' },
    ];
    enforceBuckets(
      req, res, next,
      options.store ?? getRateLimitStore(),
      buckets,
      windowMs,
      options.failurePolicy ?? config.rateLimitRedisFailurePolicy,
    );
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
    enforceBuckets(
      req, res, next,
      options.store ?? getRateLimitStore(),
      [{
        key: `anchor-restore|${invoiceId}|${clientKeyFromRequest(req)}`,
        limit: maxRequests,
        code: 'RATE_LIMITED',
      }],
      windowMs,
      options.failurePolicy ?? getConfig().rateLimitRedisFailurePolicy,
    );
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
    const config = getConfig();
    enforceBuckets(
      req, res, next,
      options.store ?? getRateLimitStore(),
      [{
        key: `seller-session|${scope}|${sellerAccount}`,
        limit: maxRequests,
        code: 'RATE_LIMITED',
      }],
      windowMs,
      options.failurePolicy ?? config.rateLimitRedisFailurePolicy,
    );
  };
}

/** Limits outbound invoice email sends per seller account and per client. */
export function emailSendRateLimit(options: RateLimitOptions = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!sellerLimitsEnabled()) {
      next();
      return;
    }
    const config = getConfig();
    const windowMs = options.windowMs ?? config.sellerRateLimitWindowMs;
    const maxRequests = options.maxRequests ?? config.sellerRateLimitMax;
    const perClientMax = options.perClientMaxRequests ?? maxRequests * 4;
    const sellerAccount = req.sellerAccount ?? clientKeyFromRequest(req);
    const client = clientKeyFromRequest(req);
    const buckets: LimitBucket[] = [
      { key: `email-send|${sellerAccount}`, limit: maxRequests, code: 'SELLER_RATE_LIMITED' },
      { key: `email-send-client|${client}`, limit: perClientMax, code: 'CLIENT_RATE_LIMITED' },
    ];
    enforceBuckets(
      req, res, next,
      options.store ?? getRateLimitStore(),
      buckets,
      windowMs,
      options.failurePolicy ?? config.rateLimitRedisFailurePolicy,
    );
  };
}

/** Limits anonymous public reads per client and path. */
export function anonymousReadRateLimit(options: RateLimitOptions = {}) {
  const prefix = options.keyPrefix ?? 'anonymous-read';
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!sellerLimitsEnabled()) {
      next();
      return;
    }
    const config = getConfig();
    const windowMs = options.windowMs ?? config.sellerRateLimitWindowMs;
    const maxRequests = options.maxRequests ?? 120;
    const client = clientKeyFromRequest(req);
    const buckets: LimitBucket[] = [{
      key: `${prefix}|${client}|${req.path}`,
      limit: maxRequests,
      code: 'RATE_LIMITED',
    }];
    enforceBuckets(
      req, res, next,
      options.store ?? getRateLimitStore(),
      buckets,
      windowMs,
      options.failurePolicy ?? config.rateLimitRedisFailurePolicy,
    );
  };
}
