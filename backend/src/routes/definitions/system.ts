/** Route definitions for service, health, docs and mock Stellar endpoints. */
import { z } from 'zod';
import { defineRoute } from '../define-route';
import { errors, isoDateTime, success } from './schemas';

export const getRoot = defineRoute({
  method: 'get',
  path: '/',
  operationId: 'getRoot',
  summary: 'Service banner',
  tags: ['System'],
  responses: {
    200: {
      description: 'Service name and mode.',
      schema: z.object({
        name: z.string(),
        version: z.string(),
        status: z.string(),
        mode: z.string(),
        documentation: z.string(),
        smtp: z.boolean(),
      }),
    },
  },
});

export const getHealth = defineRoute({
  method: 'get',
  path: '/api/health',
  operationId: 'getHealth',
  summary: 'Liveness check',
  tags: ['System'],
  responses: {
    200: {
      description: 'Service is up.',
      schema: z
        .object({
          status: z.string(),
          timestamp: z.iso.datetime({ offset: true }),
          service: z.string(),
          mode: z.string(),
          message: z.string(),
          smtp: z.boolean(),
        })
        .meta({ id: 'HealthStatus' }),
    },
  },
});

/** Storage reachability probe used by readiness and health detail (#1279). */
const StorageCheck = z
  .object({
    mode: z.enum(['memory', 'postgres']),
    reachable: z.boolean(),
    migrated: z.boolean(),
    latencyMs: z.number(),
    error: z.string().optional(),
  })
  .meta({ id: 'StorageCheck' });

/** Per-job status reported by the job runner (#1279). */
const JobStatus = z
  .object({
    name: z.string(),
    intervalMs: z.number().int(),
    timeoutMs: z.number().int(),
    leader: z.boolean().nullable(),
    running: z.boolean(),
    runCount: z.number().int(),
    consecutiveFailures: z.number().int(),
    lastStartedAt: z.string().nullable(),
    lastSucceededAt: z.string().nullable(),
    lastFinishedAt: z.string().nullable(),
    lastDurationMs: z.number().nullable(),
    lastError: z.string().nullable(),
    nextRunAt: z.string().nullable(),
    stalled: z.boolean().describe('Led here but no success within 3x the interval.'),
  })
  .meta({ id: 'JobStatus' });

/** Anchor TTL keeper health snapshot (#1238). */
const KeeperHealth = z
  .object({
    enabled: z.boolean(),
    accountPublicKey: z.string().nullable(),
    balanceXlm: z.string().nullable(),
    nextExpiryLedger: z.number().int().nullable(),
    nextExpiryApproximateAt: isoDateTime.nullable(),
    dailySpentStroops: z.string(),
    dailyBudgetStroops: z.string(),
    lastRunAt: isoDateTime.nullable(),
    lastStopReason: z.string().nullable(),
  })
  .meta({ id: 'KeeperHealth' });

const HealthDetail = z
  .object({
    status: z.enum(['ok', 'error']),
    message: z.string().optional(),
    service: z.string(),
    version: z.string(),
    network: z.string(),
    networkStatus: z.string(),
    horizonStatus: z.string(),
    environment: z.string(),
    uptime: z.object({ seconds: z.number().int(), human: z.string() }),
    timestamp: z.iso.datetime({ offset: true }),
    endpoints: z.object({
      health: z.string(),
      detail: z.string(),
      live: z.string(),
      ready: z.string(),
    }),
    latestLedger: z.number().int().optional(),
    horizonFreshness: z.object({
      coreLatestLedger: z.number().int().optional(),
      historyLatestLedger: z.number().int().optional(),
      ledgerGap: z.number().int().optional(),
      latestLedgerClosedAt: z.iso.datetime({ offset: true }).optional(),
      latestLedgerAgeSeconds: z.number().int().optional(),
      stale: z.boolean(),
    }).optional(),
    sorobanRpc: z.object({
      configured: z.boolean(),
      reachable: z.boolean(),
      latestLedger: z.number().int().optional(),
    }),
    // Added by the job runner (#1279).
    shuttingDown: z.boolean(),
    storage: StorageCheck,
    jobs: z.array(JobStatus),
    jobsStalled: z.boolean().describe('True when any job led by this instance is stalled.'),
    keeper: KeeperHealth,
  })
  .meta({ id: 'HealthDetail' });

/** Registered on the router in src/routes/health-detail.ts (mounted at /api). */
export const getHealthDetail = defineRoute({
  method: 'get',
  path: '/api/health/detail',
  operationId: 'getHealthDetail',
  summary: 'Detailed health including a Horizon probe',
  tags: ['System'],
  responses: {
    200: { description: 'Healthy.', schema: HealthDetail },
    503: { description: 'Misconfigured or Horizon unreachable.', schema: HealthDetail },
  },
});

export const getOpenApiDocument = defineRoute({
  method: 'get',
  path: '/api/openapi.json',
  operationId: 'getOpenApiDocument',
  summary: 'This OpenAPI 3.1 document',
  tags: ['System'],
  responses: {
    200: {
      description: 'OpenAPI 3.1 document generated from the route definitions.',
      schema: z.object({ openapi: z.string(), info: z.object({}).loose(), paths: z.object({}).loose() }).loose(),
    },
  },
});

export const getStellarAccount = defineRoute({
  method: 'get',
  path: '/api/stellar/account',
  operationId: 'getStellarAccount',
  summary: 'Mock Stellar account (MVP placeholder data)',
  tags: ['Stellar'],
  query: z.object({ publicKey: z.string().optional() }),
  responses: {
    200: {
      description: 'Static placeholder account.',
      schema: success(
        z
          .object({
            publicKey: z.string(),
            balances: z.array(z.object({ assetCode: z.string(), balance: z.string() })),
            sequence: z.string(),
            subentryCount: z.number().int(),
          })
          .meta({ id: 'StellarAccount' }),
      ),
    },
    ...errors(400),
  },
});

/** Liveness probe (#1279): never checks dependencies. Mounted at /api via health-detail.ts. */
export const getHealthLive = defineRoute({
  method: 'get',
  path: '/api/health/live',
  operationId: 'getHealthLive',
  summary: 'Process liveness only',
  tags: ['System'],
  responses: {
    200: {
      description: 'The process is up and serving requests.',
      schema: z.object({ status: z.literal('ok'), timestamp: z.iso.datetime({ offset: true }) }),
    },
  },
});

const ReadinessBody = z
  .object({
    status: z.enum(['ready', 'not_ready', 'shutting_down']),
    timestamp: z.iso.datetime({ offset: true }),
    checks: z.object({
      started: z.boolean(),
      shuttingDown: z.boolean(),
      storage: z
        .object({
          mode: z.enum(['memory', 'postgres']),
          reachable: z.boolean(),
          migrated: z.boolean(),
          latencyMs: z.number(),
        })
        .nullable()
        .describe('null while shutting down (the database probe is skipped).'),
      network: z.object({ name: z.string(), valid: z.boolean() }),
      horizonProbed: z.boolean(),
    }),
  })
  .meta({ id: 'Readiness' });

/** Readiness probe (#1279): 503 until storage, network config and Horizon are OK, and while draining. */
export const getHealthReady = defineRoute({
  method: 'get',
  path: '/api/health/ready',
  operationId: 'getHealthReady',
  summary: 'Readiness for traffic (storage, network config, first Horizon probe, not draining)',
  tags: ['System'],
  responses: {
    200: { description: 'Ready to receive traffic.', schema: ReadinessBody },
    503: { description: 'Starting up, a dependency is not ready, or shutting down.', schema: ReadinessBody },
  },
});

/**
 * Prometheus scrape endpoint (#1278). Text exposition format, so it is
 * documented but not checked at runtime. 404 when METRICS_TOKEN is unset.
 */
export const getMetrics = defineRoute({
  method: 'get',
  path: '/metrics',
  operationId: 'getMetrics',
  summary: 'Prometheus metrics (bearer METRICS_TOKEN)',
  tags: ['System'],
  responses: {
    200: {
      description: 'Prometheus text exposition format 0.0.4.',
      contentType: 'text/plain',
      schema: z.string(),
    },
    // 401: missing or wrong bearer token; 404: metrics disabled (METRICS_TOKEN unset).
    ...errors(401, 404),
  },
});
