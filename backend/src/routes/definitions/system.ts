/** Route definitions for service, health, docs and mock Stellar endpoints. */
import { z } from 'zod';
import { defineRoute } from '../define-route';
import { errors, success } from './schemas';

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
    endpoints: z.object({ health: z.string(), detail: z.string() }),
    latestLedger: z.number().int().optional(),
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
