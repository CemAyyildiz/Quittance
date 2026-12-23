// Structured JSON logger.
//
// Every entry is one line of JSON on stdout (stderr for `error`). The module
// keeps its original exports (`info`, `warn`, `error`, `errorFields`, the
// default object) so existing callers such as the webhook service keep working,
// and adds:
//
// - `debug` level and a LOG_LEVEL threshold (debug | info | warn | error | silent);
// - request/job context carried through async calls with AsyncLocalStorage
//   (`runWithLogContext`), plus `child()` loggers with fixed fields;
// - Error serialisation to name/message/code/stack only, so HTTP client errors
//   never leak their request config (headers, bodies) into logs;
// - redaction that walks nested objects and arrays (cycle-safe, depth-limited)
//   and scrubs sensitive key names at any depth and sensitive value shapes
//   (Stellar secret seeds, bearer tokens, webhook secrets/signatures, emails).

import { AsyncLocalStorage } from 'async_hooks';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogContext = Record<string, unknown>;

const LEVEL_RANK: Record<LogLevel | 'silent', number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

/**
 * The threshold is read from the environment on every call (a cheap lookup)
 * rather than cached at import, so tests and operators can change LOG_LEVEL
 * without reloading modules. Unknown values fall back to `info`.
 */
const threshold = (): number => {
  const raw = (process.env.LOG_LEVEL ?? '').trim().toLowerCase();
  return raw in LEVEL_RANK ? LEVEL_RANK[raw as LogLevel] : LEVEL_RANK.info;
};

export const isLevelEnabled = (level: LogLevel): boolean => LEVEL_RANK[level] >= threshold();

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

export const REDACTED = '[REDACTED]';

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
// Stellar secret seed: "S" + 55 base32 characters (StrKey ed25519 seed).
// Public keys start with "G", so they are left alone.
const STELLAR_SEED_PATTERN = /\bS[A-Z2-7]{55}\b/g;
// "Bearer <token>" in any case, as it appears in Authorization headers.
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
// Webhook secrets are free-form (WEBHOOK_SECRET), but the common provider
// shape `whsec_...` is scrubbed wherever it appears, and so is the value of
// our own `x-quittance-signature` header (`sha256=<hex>`, see webhook.service).
const WEBHOOK_SECRET_PATTERN = /\bwhsec_[A-Za-z0-9+/=_-]+/g;
const WEBHOOK_SIGNATURE_PATTERN = /\bsha256=[0-9a-f]{64}\b/gi;

/**
 * Key names whose values are always replaced, at any depth. This keeps the
 * original (deliberately broad) substrings — `key` also catches `apiKey`,
 * `idempotencyKey` and `publicKey` — and adds cookie/signature/`pass`.
 */
const SENSITIVE_KEY_PATTERN = /secret|password|passwd|token|key|auth|cookie|signature|credential|^pass$/i;
// Email fields are dropped entirely so a missing email does not change log shape.
const EMAIL_KEY_PATTERN = /email/i;

const MAX_DEPTH = 8;
const MAX_ARRAY_ITEMS = 100;

/**
 * Configured secrets are scrubbed by exact value too, so a secret that ends up
 * inside an unrelated string (a URL, an error message) is still caught. Short
 * values are skipped to avoid redacting ordinary words.
 */
const configuredSecrets = (): string[] =>
  [process.env.WEBHOOK_SECRET, process.env.METRICS_TOKEN, process.env.SMTP_PASS].filter(
    (v): v is string => typeof v === 'string' && v.length >= 8,
  );

export const redactString = (value: string): string => {
  let out = value
    .replace(STELLAR_SEED_PATTERN, REDACTED)
    .replace(BEARER_PATTERN, `Bearer ${REDACTED}`)
    .replace(WEBHOOK_SECRET_PATTERN, REDACTED)
    .replace(WEBHOOK_SIGNATURE_PATTERN, REDACTED)
    .replace(EMAIL_PATTERN, REDACTED);
  for (const secret of configuredSecrets()) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  return out;
};

export interface SerializedError {
  name: string;
  message: string;
  code?: string | number;
  stack?: string;
}

/**
 * Reduce an error to name, message, code and stack. Everything else on the
 * object (Axios/Horizon `config`, `response`, request bodies) is dropped on
 * purpose: those fields routinely carry headers and payloads.
 */
export const serializeError = (err: unknown): SerializedError => {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const out: SerializedError = { name: err.name, message: redactString(String(err.message)) };
    if (typeof code === 'string' || typeof code === 'number') out.code = code;
    if (err.stack) out.stack = redactString(err.stack);
    return out;
  }
  return { name: 'NonError', message: redactString(String(err)) };
};

/** Recursively redact a value. `seen` holds ancestors for cycle detection. */
const redactValue = (value: unknown, depth: number, seen: WeakSet<object>): unknown => {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'function' || typeof value === 'symbol') return undefined;
    return value;
  }
  if (value instanceof Error) return serializeError(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Truncated]';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => redactValue(item, depth + 1, seen));
      if (value.length > MAX_ARRAY_ITEMS) items.push(`[${value.length - MAX_ARRAY_ITEMS} more]`);
      return items;
    }
    const source = value instanceof Map ? Object.fromEntries(value) : value;
    return redactObject(source as Record<string, unknown>, depth + 1, seen);
  } finally {
    // Remove on the way out so a shared (non-cyclic) reference used twice is
    // still logged both times; only true ancestors count as cycles.
    seen.delete(value);
  }
};

const redactObject = (obj: Record<string, unknown>, depth: number, seen: WeakSet<object>): LogContext => {
  const out: LogContext = {};
  for (const [key, value] of Object.entries(obj)) {
    if (EMAIL_KEY_PATTERN.test(key)) continue;
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = REDACTED;
      continue;
    }
    const redacted = redactValue(value, depth, seen);
    if (redacted !== undefined) out[key] = redacted;
  }
  return out;
};

/** Redact an arbitrary context object (exported for tests and other sinks). */
export const redact = (ctx: LogContext): LogContext => redactObject(ctx, 0, new WeakSet());

/** Safe error fields for logs: message only, never the original payload. */
export const errorFields = (error: unknown): { error: string } => {
  if (error instanceof Error) {
    return { error: redactString(String(error.message)) };
  }
  return { error: redactString(String(error)) };
};

// ---------------------------------------------------------------------------
// Async context
// ---------------------------------------------------------------------------

/**
 * What travels with a request or job through async calls. `fields` are added
 * to every log line; `route` lazily resolves the matched route pattern (it is
 * only known once Express has routed the request) and is used by metrics.
 */
export interface LogScope {
  fields: LogContext;
  route?: () => string;
}

const storage = new AsyncLocalStorage<LogScope>();

/** Run `fn` with `fields` attached to every log line written inside it. */
export function runWithLogContext<T>(fields: LogContext, fn: () => T, route?: () => string): T {
  const parent = storage.getStore();
  return storage.run({ fields: { ...parent?.fields, ...fields }, route: route ?? parent?.route }, fn);
}

export const getLogScope = (): LogScope | undefined => storage.getStore();

/** Add fields to the current scope (e.g. once a handler knows the account). */
export const addLogContext = (fields: LogContext): void => {
  const scope = storage.getStore();
  if (scope) Object.assign(scope.fields, fields);
};

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

const write = (level: LogLevel, message: string, bound: LogContext, ctx?: LogContext): void => {
  if (!isLevelEnabled(level)) return;
  const scoped = storage.getStore()?.fields;
  const entry = {
    level,
    message: redactString(String(message)),
    timestamp: new Date().toISOString(),
    ...redact({ ...scoped, ...bound, ...ctx }),
  };
  let line: string;
  try {
    // JSON.stringify escapes newlines and control characters, so the entry
    // always stays on one line no matter what the values contain.
    line = JSON.stringify(entry);
  } catch {
    line = JSON.stringify({ level, message: entry.message, timestamp: entry.timestamp, logError: 'unserialisable context' });
  }
  const stream = level === 'error' ? process.stderr : process.stdout;
  stream.write(line + '\n');
};

export interface Logger {
  debug(message: string, ctx?: LogContext): void;
  info(message: string, ctx?: LogContext): void;
  warn(message: string, ctx?: LogContext): void;
  error(message: string, ctx?: LogContext): void;
  /** A logger that adds `fields` to every entry (on top of the async scope). */
  child(fields: LogContext): Logger;
}

const makeLogger = (bound: LogContext): Logger => ({
  debug: (message, ctx) => write('debug', message, bound, ctx),
  info: (message, ctx) => write('info', message, bound, ctx),
  warn: (message, ctx) => write('warn', message, bound, ctx),
  error: (message, ctx) => write('error', message, bound, ctx),
  child: (fields) => makeLogger({ ...bound, ...fields }),
});

const root = makeLogger({});

export const debug = root.debug;
export const info = root.info;
export const warn = root.warn;
export const error = root.error;
export const child = root.child;

export default root;
