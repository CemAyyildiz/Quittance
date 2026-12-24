/**
 * Route definitions for /api/auth/* (seller wallet sign-in). Handlers live in
 * src/routes/seller-auth.ts.
 */
import { z } from 'zod';
import { defineRoute } from '../define-route';
import { EXAMPLE_SELLER, errors } from './schemas';

const TAGS = ['Auth'];

export const getAuthChallenge = defineRoute({
  method: 'get',
  path: '/api/auth/challenge',
  operationId: 'getAuthChallenge',
  summary: 'Get a SEP-10 style challenge transaction for a seller account',
  tags: TAGS,
  query: z.object({
    account: z.string().optional().meta({ description: 'Seller account (G...) that will sign the challenge.', example: EXAMPLE_SELLER }),
  }),
  responses: {
    200: {
      description: 'Challenge transaction for the wallet to sign.',
      schema: z.object({
        transaction: z.string().meta({ description: 'Challenge transaction envelope (base64 XDR).' }),
        network_passphrase: z.string(),
      }),
    },
    ...errors(400, 429, 503),
  },
});

export const exchangeAuthToken = defineRoute({
  method: 'post',
  path: '/api/auth/token',
  operationId: 'exchangeAuthToken',
  summary: 'Exchange a signed challenge for a seller session token',
  description: 'Each challenge can be exchanged once.',
  tags: TAGS,
  body: z.object({
    transaction: z.unknown().optional().meta({ description: 'The challenge transaction signed by the seller (base64 XDR).' }),
  }),
  responses: {
    200: {
      description: 'Session token.',
      schema: z.object({
        token: z.string(),
        expiresAt: z.number().int().meta({ description: 'Expiry as Unix seconds.' }),
      }),
    },
    ...errors(400, 401, 429, 503),
  },
});

export const getAuthSession = defineRoute({
  method: 'get',
  path: '/api/auth/session',
  operationId: 'getAuthSession',
  summary: 'Return the seller account of the bearer session',
  tags: TAGS,
  headers: {
    Authorization: { description: 'Bearer <session token>.', required: true },
  },
  responses: {
    200: { description: 'The signed-in seller.', schema: z.object({ account: z.string() }) },
    ...errors(401, 503),
  },
});
