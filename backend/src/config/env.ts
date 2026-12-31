/**
 * Typed backend configuration (issue #1318).
 *
 * `process.env` is read here, once, and turned into a frozen config object.
 * Every other module imports `getConfig()`; an ESLint rule forbids direct
 * `process.env` access elsewhere in `backend/src` (see eslint.config.mjs).
 *
 * Startup errors list variable names only, never their values.
 */
import * as path from 'path';
import dotenv from 'dotenv';
import { z } from 'zod';
import { StrKey } from '@stellar/stellar-sdk';
import logger from '../utils/log';

// Load .env once, from the backend directory, without overriding real env.
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export const CONFIG_KEYS = [
  'NODE_ENV',
  'PORT',
  'FRONTEND_URL',
  'DATABASE_URL',
  'DATABASE_SSL_CA',
  'REDIS_HOST',
  'REDIS_PORT',
  'REDIS_URL',
  'STELLAR_NETWORK',
  'STELLAR_HORIZON_URL',
  'HORIZON_MAX_LEDGER_AGE_SECONDS',
  'SELLER_PUBLIC_KEY',
  'SELLER_SECRET_KEY',
  'ALLOW_SIMULATE',
  'FEE_SPONSOR_SECRET_KEY',
  'FEE_SPONSOR_SELLER_ALLOWLIST',
  'FEE_SPONSOR_MAX_FEE_STROOPS',
  'FEE_SPONSOR_DAILY_BUDGET_STROOPS',
  'FEE_SPONSOR_MAX_INVOICE_ATTEMPTS',
  'FEE_SPONSOR_MAX_PAYER_DAILY',
  'SEP7_SIGNING_SECRET',
  'URI_REQUEST_SIGNING_SECRET',
  'SEP7_ORIGIN_DOMAIN',
  'RATE_LIMIT_ENABLED',
  'SELLER_RATE_LIMIT_ENABLED',
  'SELLER_RATE_LIMIT_WINDOW_MS',
  'SELLER_RATE_LIMIT_MAX',
  'RATE_LIMIT_MAX_KEYS',
  'RATE_LIMIT_REDIS_FAILURE_POLICY',
  'RATE_LIMIT_REDIS_LOG_INTERVAL_MS',
  'INVOICE_VERIFY_RATE_LIMIT_MAX',
  'SOROBAN_RPC_URL',
  'SOROBAN_RPC_URLS',
  'RECURRING_CONTRACT_ID',
  'RECURRING_SYNC_TOKEN',
  'ESCROW_CONTRACT_ID',
  'ESCROW_TOKEN_CONTRACTS',
  'ESCROW_SYNC_TOKEN',
  'AUTH_SIGNING_SECRET',
  'AUTH_TOKEN_SECRET',
  'AUTH_HOME_DOMAIN',
  'AUTH_TOKEN_LIFETIME_SECONDS',
  'AUTH_REFRESH_LIFETIME_SECONDS',
  'SPONSORED_TRUSTLINE_SEED',
  'SPONSORED_TRUSTLINE_SELLERS',
  'IDEMPOTENCY_MAX_KEYS',
  'INVOICE_BATCH_MAX_COUNT',
  'INVOICE_BATCH_MAX_TOTAL_STROOPS',
  'INVOICE_BATCH_MAX_BODY_BYTES',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'EMAIL_LINK_SECRET',
  'API_PUBLIC_URL',
  'EMAIL_MAX_ATTEMPTS',
  'EMAIL_RETRY_BASE_MS',
  'EMAIL_RETRY_MAX_MS',
  'EMAIL_LEASE_MS',
  'EMAIL_BATCH_SIZE',
  'EMAIL_REMINDER_LEAD_MS',
  'EMAIL_PER_INVOICE_LIMIT',
  'EMAIL_PER_SELLER_LIMIT',
  'EMAIL_LIMIT_WINDOW_MS',
  'EMAIL_WORKER_INTERVAL_MS',
  'WEBHOOK_URL',
  'WEBHOOK_SECRET',
  'WEBHOOK_MAX_PAYLOAD_BYTES',
  'WEBHOOK_MAX_RESPONSE_BYTES',
  'WEBHOOK_LEASE_MS',
  'WEBHOOK_TIMEOUT_MS',
  'WEBHOOK_MAX_ATTEMPTS',
  'WEBHOOK_RETRY_BASE_MS',
  'WEBHOOK_MAX_BACKOFF_MS',
  'WEBHOOK_RETRY_HORIZON_MS',
  'WEBHOOK_AUTO_DISABLE_FAILURES',
  'WEBHOOK_BATCH_SIZE',
  'WEBHOOK_POLL_INTERVAL_MS',
  'WEBHOOK_MAX_DESTINATIONS_PER_SELLER',
  'WEBHOOK_SECRET_OVERLAP_SECONDS',
  'PUBLIC_URL',
  'APP_URL',
  'SELF_URL',
  'RECEIPT_ANCHOR_CONTRACT_ID',
  'ANCHOR_CONTRACT_ID',
  'KEEPER_SECRET_KEY',
  'KEEPER_MARGIN_LEDGERS',
  'KEEPER_EXTEND_TO_LEDGERS',
  'KEEPER_BATCH_SIZE',
  'KEEPER_RUN_BUDGET_STROOPS',
  'KEEPER_DAILY_BUDGET_STROOPS',
  'KEEPER_INTERVAL_MS',
  'TEST_MODE',
  'REQUIRE_INVOICE_TEST_DATABASE',
  'INVOICE_TEST_DATABASE_URL',
  // Read by their own modules (logging, metrics, proxy, proof PDF, event
  // streams); listed so the example files stay in step with the schema.
  'LOG_LEVEL',
  'METRICS_TOKEN',
  'TRUST_PROXY',
  'PROOF_LINK_SECRET',
  'PROOF_PDF_CONCURRENCY',
  'PROOF_PDF_QUEUE',
  'PROOF_PDF_TIMEOUT_MS',
  'PROOF_PDF_MAX_HEAP_MB',
  'PROOF_PDF_RETRY_AFTER_SECONDS',
  'PROOF_PDF_CACHE_MAX_BYTES',
  'SSE_MAX_CONNECTIONS_PER_CLIENT',
  'SSE_MAX_CONNECTIONS',
  'SSE_HEARTBEAT_MS',
  'SSE_RETRY_MS',
  'SSE_MAX_BUFFERED_BYTES',
  'INVOICE_EVENT_BUFFER_PER_INVOICE',
  'INVOICE_EVENT_BUFFER_INVOICES',
  'INVOICE_EVENT_BUFFER_GLOBAL',
] as const;

export type ConfigKey = (typeof CONFIG_KEYS)[number];
export type RawEnv = Partial<Record<ConfigKey | string, string | undefined>>;

export type NodeEnv = 'development' | 'test' | 'production';

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
}

export interface EmailConfig {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  leaseMs: number;
  batchSize: number;
  reminderLeadMs: number;
  perInvoiceLimit: number;
  perSellerLimit: number;
  limitWindowMs: number;
  workerIntervalMs: number;
}

export interface WebhookRuntimeConfig {
  maxPayloadBytes: number;
  maxResponseBytes: number;
  leaseMs: number;
  timeoutMs: number;
  maxAttempts: number;
  retryBaseMs: number;
  maxBackoffMs: number;
  retryHorizonMs: number;
  autoDisableFailures: number;
  batchSize: number;
  pollIntervalMs: number;
  maxDestinationsPerSeller: number;
  secretOverlapSeconds: number;
}

export interface AppConfig {
  readonly nodeEnv: NodeEnv;
  readonly profile: NodeEnv;
  readonly isProduction: boolean;
  readonly testMode: boolean;
  readonly port: number;
  readonly frontendUrl: string;
  readonly frontendOrigins: readonly string[];
  readonly databaseUrl: string | undefined;
  /** Sponsor signing seed for payer trustlines; unset disables sponsorship. */
  readonly sponsoredTrustlineSeed: string | undefined;
  /** Seller accounts whose invoices may offer sponsored trustlines. */
  readonly sponsoredTrustlineSellers: readonly string[];
  readonly databaseSslCa: string | undefined;
  readonly redisHost: string;
  readonly redisPort: number;
  /** Redis connection URL; selecting it makes the rate limiter store-backed. */
  readonly redisUrl: string | undefined;
  /** Express `trust proxy` setting (hop count, CIDR list, or named range). */
  readonly trustProxy: string | undefined;
  /** What the limiter does when Redis is unreachable; `deny` in production. */
  readonly rateLimitRedisFailurePolicy: 'allow' | 'deny';
  readonly rateLimitRedisLogIntervalMs: number;
  /** Per-invoice verify allowance, sized apart from the per-client one. */
  readonly invoiceVerifyRateLimitMax: number;
  readonly stellarNetwork: string;
  readonly stellarHorizonUrl: string;
  readonly stellarHorizonUrlExplicit: boolean;
  readonly horizonMaxLedgerAgeSeconds: number;
  readonly allowSimulate: boolean;
  /** Signing seed of the fee-bump sponsor account; unset disables fee sponsorship. */
  readonly feeSponsorSecretKey: string | undefined;
  /** Seller accounts whose invoices may have their network fee sponsored. */
  readonly feeSponsorSellerAllowlist: readonly string[];
  /** Highest per-operation fee the sponsor pays, in stroops. */
  readonly feeSponsorMaxFeeStroops: number;
  /** Total sponsored fees per UTC day, in stroops. */
  readonly feeSponsorDailyBudgetStroops: number;
  /** Sponsored envelopes per invoice. */
  readonly feeSponsorMaxInvoiceAttempts: number;
  /** Sponsored envelopes per payer account per UTC day. */
  readonly feeSponsorMaxPayerDaily: number;
  /** SEP-7 URI request signing seed; unset disables URI signing. */
  readonly sep7SigningSecret: string | undefined;
  /** origin_domain advertised in signed SEP-7 URIs; defaults to FRONTEND_URL host. */
  readonly sep7OriginDomain: string | undefined;
  readonly rateLimitEnabled: boolean;
  readonly sellerRateLimitEnabled: boolean;
  readonly sellerRateLimitWindowMs: number;
  readonly sellerRateLimitMax: number;
  /** Most distinct clients the in-memory rate limiter tracks. */
  readonly rateLimitMaxKeys: number;
  /** Most completed idempotency keys kept in memory. */
  readonly idempotencyMaxKeys: number;
  /** CSV batch invoice limits (#1266). Total is a decimal string: stroop
   * totals can exceed Number.MAX_SAFE_INTEGER, so it stays unparsed here. */
  readonly invoiceBatchMaxCount: number;
  readonly invoiceBatchMaxTotalStroops: string | undefined;
  readonly invoiceBatchMaxBodyBytes: number;
  readonly smtp: Readonly<SmtpConfig> | null;
  readonly emailLinkSecret: string | undefined;
  readonly apiPublicUrl: string;
  readonly email: Readonly<EmailConfig>;
  readonly webhookUrl: string | undefined;
  /** Soroban RPC endpoint for contract event indexing (recurring charges). */
  readonly sorobanRpcUrl: string | undefined;
  readonly sorobanRpcUrls: readonly string[];
  /** Public simulation source for read-only contract calls; never a signing key. */
  readonly sellerPublicKey: string | undefined;
  readonly webhookSecret: string | undefined;
  readonly webhook: Readonly<WebhookRuntimeConfig>;
  readonly publicUrl: string | undefined;
  readonly appUrl: string | undefined;
  readonly selfUrl: string | undefined;
  readonly anchorContractId: string | undefined;
  /** Dedicated low-privilege keeper seed for anchor TTL extensions/restores (#1238). */
  readonly keeperSecretKey: string | undefined;
  readonly keeperMarginLedgers: number;
  readonly keeperExtendToLedgers: number;
  readonly keeperBatchSize: number;
  readonly keeperRunBudgetStroops: number;
  readonly keeperDailyBudgetStroops: number;
  readonly keeperIntervalMs: number;
  readonly escrowContractId: string | undefined;
  readonly escrowTokenContracts: string | undefined;
  readonly escrowSyncToken: string | undefined;
  readonly requireInvoiceTestDatabase: boolean;
  readonly invoiceTestDatabaseUrl: string | undefined;
}

export class ConfigError extends Error {
  readonly variables: string[];

  constructor(issues: { variable: string; message: string }[]) {
    const variables = [...new Set(issues.map((issue) => issue.variable))];
    const details = issues
      .map((issue) => `${issue.variable}: ${issue.message}`)
      .join('; ');
    super(`Invalid environment configuration: ${variables.join(', ')} (${details})`);
    this.name = 'ConfigError';
    this.variables = variables;
  }
}

const REQUIRED_SMTP_KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'] as const;
const MIN_WEBHOOK_SECRET_LENGTH = 16;
const EMAIL_WORKER_DEFAULT_MS = 5_000;

function cleanValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function cleanEnv(env: RawEnv): Record<string, string | undefined> {
  const cleaned: Record<string, string | undefined> = {};
  for (const key of CONFIG_KEYS) cleaned[key] = cleanValue(env[key]);
  return cleaned;
}

const booleanFlag = (defaultValue: boolean) =>
  z.preprocess((value) => {
    if (value === undefined) return undefined;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1') return true;
      if (normalized === 'false' || normalized === '0') return false;
    }
    return value;
  }, z.boolean({ error: 'must be true or false' }).default(defaultValue));

const integerValue = (defaultValue: number, min = 1, max = Number.MAX_SAFE_INTEGER) =>
  z.preprocess((value) => {
    if (value === undefined) return undefined;
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value);
    return value;
  }, z.number({ error: 'must be an integer' }).int('must be an integer').min(min, `must be at least ${min}`).max(max, `must be at most ${max}`).default(defaultValue));

const optionalString = z.preprocess((value) => value, z.string().min(1, 'must not be empty').optional());
const optionalUrl = z.preprocess(
  (value) => value,
  z.string().url('must be a valid URL').refine(
    (value) => /^https?:\/\//i.test(value),
    'must use http or https',
  ).optional(),
);

const rawSchema = z.object({
  NODE_ENV: z.preprocess(
    (value) => value,
    z.enum(['development', 'test', 'production'], {
      error: 'must be development, test, or production',
    }).default('development'),
  ),
  PORT: integerValue(3001, 1, 65535),
  FRONTEND_URL: z.string().min(1, 'must not be empty').default('http://localhost:3000'),
  DATABASE_URL: z.preprocess(
    (value) => value,
    z.string().url('must be a valid URL').refine(
      (value) => /^postgres(ql)?:\/\//i.test(value),
      'must be a postgres:// URL',
    ).optional(),
  ),
  DATABASE_SSL_CA: optionalString,
  REDIS_HOST: z.string().min(1, 'must not be empty').default('localhost'),
  REDIS_PORT: integerValue(6379, 1, 65535),
  REDIS_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().url('must be a valid URL').refine(
      (value) => /^rediss?:\/\//i.test(value),
      'must be a redis:// or rediss:// URL',
    ).optional(),
  ),
  STELLAR_NETWORK: z.string().min(1, 'must not be empty').default('TESTNET'),
  STELLAR_HORIZON_URL: optionalUrl,
  HORIZON_MAX_LEDGER_AGE_SECONDS: integerValue(60, 5, 3600),
  ALLOW_SIMULATE: booleanFlag(false),
  FEE_SPONSOR_SECRET_KEY: optionalString,
  FEE_SPONSOR_SELLER_ALLOWLIST: optionalString,
  FEE_SPONSOR_MAX_FEE_STROOPS: integerValue(10_000, 100, 10_000_000),
  FEE_SPONSOR_DAILY_BUDGET_STROOPS: integerValue(5_000_000),
  FEE_SPONSOR_MAX_INVOICE_ATTEMPTS: integerValue(3, 1, 100),
  FEE_SPONSOR_MAX_PAYER_DAILY: integerValue(5, 1, 1_000),
  SEP7_SIGNING_SECRET: optionalString,
  URI_REQUEST_SIGNING_SECRET: optionalString,
  SEP7_ORIGIN_DOMAIN: optionalString,
  RATE_LIMIT_ENABLED: booleanFlag(false),
  SELLER_RATE_LIMIT_ENABLED: booleanFlag(true),
  SELLER_RATE_LIMIT_WINDOW_MS: integerValue(60_000),
  SELLER_RATE_LIMIT_MAX: integerValue(60),
  RATE_LIMIT_MAX_KEYS: integerValue(50_000, 1),
  RATE_LIMIT_REDIS_FAILURE_POLICY: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.enum(['allow', 'deny']).optional(),
  ),
  RATE_LIMIT_REDIS_LOG_INTERVAL_MS: integerValue(60_000, 1),
  INVOICE_VERIFY_RATE_LIMIT_MAX: integerValue(240, 1),
  SOROBAN_RPC_URL: optionalUrl,
  SOROBAN_RPC_URLS: optionalString,
  SELLER_PUBLIC_KEY: optionalString,
  RECURRING_CONTRACT_ID: optionalString,
  RECURRING_SYNC_TOKEN: optionalString,
  ESCROW_CONTRACT_ID: optionalString,
  ESCROW_TOKEN_CONTRACTS: optionalString,
  ESCROW_SYNC_TOKEN: optionalString,
  // Seller sign-in; validated by services/auth.service.ts (required in production).
  AUTH_SIGNING_SECRET: optionalString,
  AUTH_TOKEN_SECRET: optionalString,
  AUTH_HOME_DOMAIN: optionalString,
  AUTH_TOKEN_LIFETIME_SECONDS: optionalString,
  AUTH_REFRESH_LIFETIME_SECONDS: optionalString,
  // Reserve-sponsored payer trustlines (#1242): a dedicated sponsor seed and a
  // comma-separated allowlist of seller accounts. Requires DATABASE_URL.
  SPONSORED_TRUSTLINE_SEED: optionalString,
  SPONSORED_TRUSTLINE_SELLERS: optionalString,
  IDEMPOTENCY_MAX_KEYS: integerValue(50_000, 1),
  INVOICE_BATCH_MAX_COUNT: integerValue(100, 1),
  INVOICE_BATCH_MAX_TOTAL_STROOPS: optionalString,
  INVOICE_BATCH_MAX_BODY_BYTES: integerValue(512 * 1024, 1),
  SMTP_HOST: optionalString,
  SMTP_PORT: integerValue(587, 1, 65535).optional(),
  SMTP_SECURE: booleanFlag(false),
  SMTP_USER: optionalString,
  SMTP_PASS: optionalString,
  SMTP_FROM: optionalString,
  EMAIL_LINK_SECRET: optionalString,
  API_PUBLIC_URL: optionalUrl,
  EMAIL_MAX_ATTEMPTS: integerValue(6),
  EMAIL_RETRY_BASE_MS: integerValue(30_000),
  EMAIL_RETRY_MAX_MS: integerValue(60 * 60_000),
  EMAIL_LEASE_MS: integerValue(2 * 60_000),
  EMAIL_BATCH_SIZE: integerValue(10),
  EMAIL_REMINDER_LEAD_MS: integerValue(24 * 60 * 60_000),
  EMAIL_PER_INVOICE_LIMIT: integerValue(8),
  EMAIL_PER_SELLER_LIMIT: integerValue(200),
  EMAIL_LIMIT_WINDOW_MS: integerValue(24 * 60 * 60_000),
  EMAIL_WORKER_INTERVAL_MS: integerValue(EMAIL_WORKER_DEFAULT_MS),
  WEBHOOK_URL: optionalUrl,
  WEBHOOK_SECRET: optionalString,
  WEBHOOK_MAX_PAYLOAD_BYTES: integerValue(64 * 1024),
  WEBHOOK_MAX_RESPONSE_BYTES: integerValue(64 * 1024),
  WEBHOOK_LEASE_MS: integerValue(30_000),
  WEBHOOK_TIMEOUT_MS: integerValue(5_000),
  WEBHOOK_MAX_ATTEMPTS: integerValue(20),
  WEBHOOK_RETRY_BASE_MS: integerValue(5_000),
  WEBHOOK_MAX_BACKOFF_MS: integerValue(60 * 60 * 1000),
  WEBHOOK_RETRY_HORIZON_MS: integerValue(6 * 60 * 60 * 1000),
  WEBHOOK_AUTO_DISABLE_FAILURES: integerValue(5),
  WEBHOOK_BATCH_SIZE: integerValue(20),
  WEBHOOK_POLL_INTERVAL_MS: integerValue(1_000),
  WEBHOOK_MAX_DESTINATIONS_PER_SELLER: integerValue(10),
  WEBHOOK_SECRET_OVERLAP_SECONDS: integerValue(24 * 60 * 60, 0),
  PUBLIC_URL: optionalUrl,
  APP_URL: optionalUrl,
  SELF_URL: optionalUrl,
  RECEIPT_ANCHOR_CONTRACT_ID: optionalString,
  ANCHOR_CONTRACT_ID: optionalString,
  KEEPER_SECRET_KEY: optionalString,
  KEEPER_MARGIN_LEDGERS: integerValue(30 * 17_280, 1),
  KEEPER_EXTEND_TO_LEDGERS: integerValue(90 * 17_280, 1),
  KEEPER_BATCH_SIZE: integerValue(20, 1, 100),
  KEEPER_RUN_BUDGET_STROOPS: integerValue(10_000_000, 100),
  KEEPER_DAILY_BUDGET_STROOPS: integerValue(50_000_000, 100),
  KEEPER_INTERVAL_MS: integerValue(60 * 60_000, 1_000),
  TEST_MODE: booleanFlag(false),
  REQUIRE_INVOICE_TEST_DATABASE: booleanFlag(false),
  INVOICE_TEST_DATABASE_URL: z.preprocess(
    (value) => value,
    z.string().url('must be a valid URL').refine(
      (value) => /^postgres(ql)?:\/\//i.test(value),
      'must be a postgres:// URL',
    ).optional(),
  ),
  LOG_LEVEL: optionalString,
  METRICS_TOKEN: optionalString,
  TRUST_PROXY: optionalString,
  PROOF_LINK_SECRET: optionalString,
  PROOF_PDF_CONCURRENCY: optionalString,
  PROOF_PDF_QUEUE: optionalString,
  PROOF_PDF_TIMEOUT_MS: optionalString,
  PROOF_PDF_MAX_HEAP_MB: optionalString,
  PROOF_PDF_RETRY_AFTER_SECONDS: optionalString,
  PROOF_PDF_CACHE_MAX_BYTES: optionalString,
  SSE_MAX_CONNECTIONS_PER_CLIENT: optionalString,
  SSE_MAX_CONNECTIONS: optionalString,
  SSE_HEARTBEAT_MS: optionalString,
  SSE_RETRY_MS: optionalString,
  SSE_MAX_BUFFERED_BYTES: optionalString,
  INVOICE_EVENT_BUFFER_PER_INVOICE: optionalString,
  INVOICE_EVENT_BUFFER_INVOICES: optionalString,
  INVOICE_EVENT_BUFFER_GLOBAL: optionalString,
});

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0'
  );
}

function collectIssues(error: z.ZodError): { variable: string; message: string }[] {
  return error.issues.map((issue) => {
    const variable = typeof issue.path[0] === 'string' && issue.path[0] ? issue.path[0] : 'config';
    return { variable, message: issue.message };
  });
}

/**
 * Parse an environment object into a frozen config object. Pure: it never
 * changes `process.env`, so tests can build any configuration directly.
 */
export function loadConfig(
  env: RawEnv = process.env as RawEnv,
  options: { warn?: (message: string) => void } = {},
): AppConfig {
  // Old deployment templates may still provide this obsolete key. Check only
  // its presence so the value is never parsed, validated, logged, or retained.
  if (env.SELLER_SECRET_KEY !== undefined && env.SELLER_SECRET_KEY !== '') {
    const warn = options.warn ?? ((message: string) => logger.warn(message));
    warn('SELLER_SECRET_KEY is ignored; Quittance never signs seller payments');
  }
  const cleaned = cleanEnv(env);
  const parsed = rawSchema.safeParse(cleaned);

  if (!parsed.success) {
    throw new ConfigError(collectIssues(parsed.error));
  }

  const data = parsed.data;
  const issues: { variable: string; message: string }[] = [];

  // SMTP settings are all present or all absent.
  const smtpPresent = REQUIRED_SMTP_KEYS.filter((key) => cleaned[key] !== undefined);
  if (smtpPresent.length > 0 && smtpPresent.length < REQUIRED_SMTP_KEYS.length) {
    for (const key of REQUIRED_SMTP_KEYS) {
      if (cleaned[key] === undefined) {
        issues.push({ variable: key, message: 'is required when any SMTP setting is set' });
      }
    }
  }

  // A webhook URL requires a strong secret; a secret without URL is ignored.
  if (cleaned.WEBHOOK_URL !== undefined) {
    if (cleaned.WEBHOOK_SECRET === undefined) {
      issues.push({ variable: 'WEBHOOK_SECRET', message: 'is required when WEBHOOK_URL is set' });
    } else if (cleaned.WEBHOOK_SECRET.length < MIN_WEBHOOK_SECRET_LENGTH) {
      issues.push({
        variable: 'WEBHOOK_SECRET',
        message: `must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters when WEBHOOK_URL is set`,
      });
    }
  }

  // The fee sponsor seed must decode; errors name the variable, not the value.
  if (data.FEE_SPONSOR_SECRET_KEY !== undefined &&
      !StrKey.isValidEd25519SecretSeed(data.FEE_SPONSOR_SECRET_KEY)) {
    issues.push({ variable: 'FEE_SPONSOR_SECRET_KEY', message: 'must be a valid Stellar secret seed' });
  }
  if (data.KEEPER_SECRET_KEY !== undefined &&
      !StrKey.isValidEd25519SecretSeed(data.KEEPER_SECRET_KEY)) {
    issues.push({ variable: 'KEEPER_SECRET_KEY', message: 'must be a valid Stellar secret seed' });
  }
  const feeSponsorSellers = (data.FEE_SPONSOR_SELLER_ALLOWLIST ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
  if (feeSponsorSellers.some((key) => !StrKey.isValidEd25519PublicKey(key))) {
    issues.push({ variable: 'FEE_SPONSOR_SELLER_ALLOWLIST', message: 'must list Stellar public keys' });
  }

  // The SEP-7 URI request signing seed must decode; errors name the variable only.
  for (const key of ['SEP7_SIGNING_SECRET', 'URI_REQUEST_SIGNING_SECRET'] as const) {
    const value = data[key];
    if (value !== undefined && !StrKey.isValidEd25519SecretSeed(value)) {
      issues.push({ variable: key, message: 'must be a valid Stellar secret seed' });
    }
  }

  const origins = data.FRONTEND_URL.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  if (origins.length === 0) {
    issues.push({ variable: 'FRONTEND_URL', message: 'must contain at least one origin' });
  }

  for (const origin of origins) {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      issues.push({ variable: 'FRONTEND_URL', message: 'must be a valid URL' });
      continue;
    }
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
      issues.push({ variable: 'FRONTEND_URL', message: 'must use http or https' });
      continue;
    }
    if (data.NODE_ENV === 'production') {
      if (parsedOrigin.protocol !== 'https:') {
        issues.push({ variable: 'FRONTEND_URL', message: 'must use HTTPS in production' });
      }
      if (isLoopbackHost(parsedOrigin.hostname)) {
        issues.push({ variable: 'FRONTEND_URL', message: 'must not point to a loopback host in production' });
      }
    }
  }

  // TESTNET, PUBLIC, or LOCAL (the Compose development chain). Unknown values
  // stay visible to health reporting in development but stop production.
  const requestedNetwork = data.STELLAR_NETWORK.trim().toUpperCase();
  if (data.NODE_ENV === 'production') {
    if (!['TESTNET', 'PUBLIC', 'LOCAL'].includes(requestedNetwork)) {
      issues.push({ variable: 'STELLAR_NETWORK', message: 'must be TESTNET, PUBLIC or LOCAL' });
    } else if (requestedNetwork === 'LOCAL') {
      issues.push({ variable: 'STELLAR_NETWORK', message: 'LOCAL requires a development server' });
    }
    if (data.STELLAR_HORIZON_URL && !data.STELLAR_HORIZON_URL.startsWith('https://')) {
      issues.push({ variable: 'STELLAR_HORIZON_URL', message: 'must use HTTPS in production' });
    }
  }

  if (data.NODE_ENV === 'production') {
    if (data.ALLOW_SIMULATE) {
      issues.push({ variable: 'ALLOW_SIMULATE', message: 'must be false in production' });
    }
    if (data.TEST_MODE) {
      issues.push({ variable: 'TEST_MODE', message: 'must be false in production' });
    }
    // Email links (unsubscribe, proof links) are built from API_PUBLIC_URL;
    // the localhost fallback would send unusable links to customers.
    if (smtpPresent.length === REQUIRED_SMTP_KEYS.length && cleaned.API_PUBLIC_URL === undefined) {
      issues.push({ variable: 'API_PUBLIC_URL', message: 'is required in production when SMTP is configured' });
    }
  }

  if (issues.length > 0) {
    throw new ConfigError(issues);
  }

  const legacyAnchor = cleaned.ANCHOR_CONTRACT_ID;
  const canonicalAnchor = cleaned.RECEIPT_ANCHOR_CONTRACT_ID;
  if (legacyAnchor !== undefined && canonicalAnchor === undefined) {
    const warn = options.warn ?? ((message: string) => logger.warn(message));
    warn('ANCHOR_CONTRACT_ID is deprecated; use RECEIPT_ANCHOR_CONTRACT_ID instead');
  }

  const stellarNetwork = data.STELLAR_NETWORK.toUpperCase();
  const stellarHorizonUrlExplicit = cleaned.STELLAR_HORIZON_URL !== undefined;
  const stellarHorizonUrl =
    data.STELLAR_HORIZON_URL ??
    (stellarNetwork === 'PUBLIC'
      ? 'https://horizon.stellar.org'
      : stellarNetwork === 'LOCAL'
        ? 'http://localhost:8000'
        : 'https://horizon-testnet.stellar.org');
  const rpcDefault = stellarNetwork === 'PUBLIC'
    ? 'https://soroban-mainnet.stellar.org'
    : stellarNetwork === 'TESTNET'
      ? 'https://soroban-testnet.stellar.org'
      : undefined;
  const configuredRpcUrls = (data.SOROBAN_RPC_URLS ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean);
  const sorobanRpcUrls = configuredRpcUrls.length > 0
    ? configuredRpcUrls
    : [data.SOROBAN_RPC_URL ?? rpcDefault].filter((url): url is string => Boolean(url));

  const smtp: SmtpConfig | null =
    smtpPresent.length === REQUIRED_SMTP_KEYS.length
      ? {
          host: data.SMTP_HOST as string,
          port: data.SMTP_PORT as number,
          secure: data.SMTP_SECURE,
          user: data.SMTP_USER as string,
          pass: data.SMTP_PASS as string,
          from: data.SMTP_FROM as string,
        }
      : null;

  const frontendUrl = origins[0];
  const email: EmailConfig = {
    maxAttempts: data.EMAIL_MAX_ATTEMPTS,
    baseDelayMs: data.EMAIL_RETRY_BASE_MS,
    maxDelayMs: data.EMAIL_RETRY_MAX_MS,
    leaseMs: data.EMAIL_LEASE_MS,
    batchSize: data.EMAIL_BATCH_SIZE,
    reminderLeadMs: data.EMAIL_REMINDER_LEAD_MS,
    perInvoiceLimit: data.EMAIL_PER_INVOICE_LIMIT,
    perSellerLimit: data.EMAIL_PER_SELLER_LIMIT,
    limitWindowMs: data.EMAIL_LIMIT_WINDOW_MS,
    workerIntervalMs: data.EMAIL_WORKER_INTERVAL_MS,
  };

  const config: AppConfig = {
    nodeEnv: data.NODE_ENV,
    profile: data.NODE_ENV,
    isProduction: data.NODE_ENV === 'production',
    testMode: data.TEST_MODE,
    port: data.PORT,
    frontendUrl,
    frontendOrigins: Object.freeze([...origins]),
    databaseUrl: data.DATABASE_URL,
    sponsoredTrustlineSeed: data.SPONSORED_TRUSTLINE_SEED,
    sponsoredTrustlineSellers: (data.SPONSORED_TRUSTLINE_SELLERS ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
    databaseSslCa: data.DATABASE_SSL_CA,
    redisHost: data.REDIS_HOST,
    redisPort: data.REDIS_PORT,
    redisUrl: data.REDIS_URL,
    trustProxy: data.TRUST_PROXY,
    rateLimitRedisFailurePolicy:
      data.RATE_LIMIT_REDIS_FAILURE_POLICY ?? (data.NODE_ENV === 'production' ? 'deny' : 'allow'),
    rateLimitRedisLogIntervalMs: data.RATE_LIMIT_REDIS_LOG_INTERVAL_MS,
    invoiceVerifyRateLimitMax: data.INVOICE_VERIFY_RATE_LIMIT_MAX,
    stellarNetwork,
    stellarHorizonUrl,
    stellarHorizonUrlExplicit,
    horizonMaxLedgerAgeSeconds: data.HORIZON_MAX_LEDGER_AGE_SECONDS,
    allowSimulate: data.ALLOW_SIMULATE,
    feeSponsorSecretKey: data.FEE_SPONSOR_SECRET_KEY,
    feeSponsorSellerAllowlist: Object.freeze(feeSponsorSellers),
    feeSponsorMaxFeeStroops: data.FEE_SPONSOR_MAX_FEE_STROOPS,
    feeSponsorDailyBudgetStroops: data.FEE_SPONSOR_DAILY_BUDGET_STROOPS,
    feeSponsorMaxInvoiceAttempts: data.FEE_SPONSOR_MAX_INVOICE_ATTEMPTS,
    feeSponsorMaxPayerDaily: data.FEE_SPONSOR_MAX_PAYER_DAILY,
    sep7SigningSecret: data.SEP7_SIGNING_SECRET ?? data.URI_REQUEST_SIGNING_SECRET,
    sep7OriginDomain: data.SEP7_ORIGIN_DOMAIN,
    rateLimitEnabled: data.RATE_LIMIT_ENABLED,
    sellerRateLimitEnabled: data.SELLER_RATE_LIMIT_ENABLED,
    sellerRateLimitWindowMs: data.SELLER_RATE_LIMIT_WINDOW_MS,
    sellerRateLimitMax: data.SELLER_RATE_LIMIT_MAX,
    rateLimitMaxKeys: data.RATE_LIMIT_MAX_KEYS,
    idempotencyMaxKeys: data.IDEMPOTENCY_MAX_KEYS,
    invoiceBatchMaxCount: data.INVOICE_BATCH_MAX_COUNT,
    invoiceBatchMaxTotalStroops: data.INVOICE_BATCH_MAX_TOTAL_STROOPS,
    invoiceBatchMaxBodyBytes: data.INVOICE_BATCH_MAX_BODY_BYTES,
    smtp: smtp ? Object.freeze(smtp) : null,
    emailLinkSecret: data.EMAIL_LINK_SECRET,
    apiPublicUrl: data.API_PUBLIC_URL ?? `http://localhost:${data.PORT}`,
    email: Object.freeze(email),
    webhookUrl: data.WEBHOOK_URL,
    sorobanRpcUrl: sorobanRpcUrls[0],
    sorobanRpcUrls: Object.freeze(sorobanRpcUrls),
    sellerPublicKey: data.SELLER_PUBLIC_KEY,
    webhookSecret: data.WEBHOOK_SECRET,
    webhook: Object.freeze({
      maxPayloadBytes: data.WEBHOOK_MAX_PAYLOAD_BYTES,
      maxResponseBytes: data.WEBHOOK_MAX_RESPONSE_BYTES,
      leaseMs: data.WEBHOOK_LEASE_MS,
      timeoutMs: data.WEBHOOK_TIMEOUT_MS,
      maxAttempts: data.WEBHOOK_MAX_ATTEMPTS,
      retryBaseMs: data.WEBHOOK_RETRY_BASE_MS,
      maxBackoffMs: data.WEBHOOK_MAX_BACKOFF_MS,
      retryHorizonMs: data.WEBHOOK_RETRY_HORIZON_MS,
      autoDisableFailures: data.WEBHOOK_AUTO_DISABLE_FAILURES,
      batchSize: data.WEBHOOK_BATCH_SIZE,
      pollIntervalMs: data.WEBHOOK_POLL_INTERVAL_MS,
      maxDestinationsPerSeller: data.WEBHOOK_MAX_DESTINATIONS_PER_SELLER,
      secretOverlapSeconds: data.WEBHOOK_SECRET_OVERLAP_SECONDS,
    }),
    publicUrl: data.PUBLIC_URL,
    appUrl: data.APP_URL,
    selfUrl: data.SELF_URL,
    anchorContractId: canonicalAnchor ?? legacyAnchor,
    keeperSecretKey: data.KEEPER_SECRET_KEY,
    keeperMarginLedgers: data.KEEPER_MARGIN_LEDGERS,
    keeperExtendToLedgers: data.KEEPER_EXTEND_TO_LEDGERS,
    keeperBatchSize: data.KEEPER_BATCH_SIZE,
    keeperRunBudgetStroops: data.KEEPER_RUN_BUDGET_STROOPS,
    keeperDailyBudgetStroops: data.KEEPER_DAILY_BUDGET_STROOPS,
    keeperIntervalMs: data.KEEPER_INTERVAL_MS,
    escrowContractId: data.ESCROW_CONTRACT_ID,
    escrowTokenContracts: data.ESCROW_TOKEN_CONTRACTS,
    escrowSyncToken: data.ESCROW_SYNC_TOKEN,
    requireInvoiceTestDatabase: data.REQUIRE_INVOICE_TEST_DATABASE,
    invoiceTestDatabaseUrl: data.INVOICE_TEST_DATABASE_URL,
  };

  return Object.freeze(config);
}

let cached: AppConfig | null = null;

/** The process-wide configuration, parsed once on first use. */
export function getConfig(): AppConfig {
  if (!cached) cached = loadConfig(process.env as RawEnv);
  return cached;
}

/**
 * Build and install a test configuration without touching the real
 * environment. Keys that are omitted fall back to safe test defaults.
 */
export function setConfigForTests(
  source: RawEnv = {},
  options: { warn?: (message: string) => void } = { warn: () => {} },
): AppConfig {
  const base: Record<string, string | undefined> = { NODE_ENV: 'test' };
  for (const key of CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(source, key)) base[key] = source[key];
  }
  const config = loadConfig(base, options);
  cached = config;
  return config;
}

/** Clear the cached config so the next getConfig() re-reads process.env. */
export function resetConfigForTests(): void {
  cached = null;
}

/** True when the config has a webhook URL and secret (both validated). */
export function webhookEnabled(config: AppConfig = getConfig()): boolean {
  return Boolean(config.webhookUrl && config.webhookSecret);
}

/**
 * Database TLS options derived from the profile. Production always verifies
 * the server certificate; DATABASE_SSL_CA adds a private CA when present.
 */
export function databaseSslOptions(
  config: AppConfig = getConfig(),
): false | { rejectUnauthorized: true; ca?: string } {
  return config.isProduction
    ? { rejectUnauthorized: true, ...(config.databaseSslCa ? { ca: config.databaseSslCa } : {}) }
    : false;
}
