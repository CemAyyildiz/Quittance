/**
 * Route definitions for /api/auth/* (seller wallet sign-in). Handlers live in
 * src/routes/seller-auth.ts.
 */
import { z } from 'zod';
import { defineRoute } from '../define-route';
import { EXAMPLE_SELLER, errors } from './schemas';

const TAGS = ['Auth'];

const BEARER = {
  Authorization: { description: 'Bearer <session token>.', required: true },
};

const sessionTokens = z.object({
  token: z.string().meta({ description: 'Access token for `Authorization: Bearer`.' }),
  refreshToken: z.string().meta({ description: 'Single-use refresh token; each refresh returns a new one.' }),
  expiresAt: z.number().int().meta({ description: 'Access token expiry as Unix seconds.' }),
});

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
  description: 'Each challenge can be exchanged once. The signatures must come from current signers of the account and reach its medium threshold; below it the answer is 401 INSUFFICIENT_SIGNER_WEIGHT with requiredWeight and providedWeight, and more signatures can be added to the same challenge. The session can be refreshed and revoked.',
  tags: TAGS,
  body: z.object({
    transaction: z.unknown().optional().meta({ description: 'The challenge transaction signed by the seller (base64 XDR).' }),
  }),
  responses: {
    200: {
      description: 'Session token.',
      schema: sessionTokens,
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
  headers: BEARER,
  responses: {
    200: { description: 'The signed-in seller.', schema: z.object({ account: z.string() }) },
    ...errors(401, 503),
  },
});

export const exchangePayerToken = defineRoute({
  method: 'post',
  path: '/api/auth/payer-token',
  operationId: 'exchangePayerToken',
  summary: 'Exchange a signed challenge for a payer token',
  description:
    'The same challenge as seller sign-in, exchanged once. The token reads /api/payer/receipts for its account only; seller routes reject it, and this route never returns a seller token.',
  tags: TAGS,
  body: z.object({
    transaction: z.unknown().optional().meta({ description: 'The challenge transaction signed by the paying account (base64 XDR).' }),
  }),
  responses: {
    200: {
      description: 'Payer token.',
      schema: z.object({
        token: z.string().meta({ description: 'Token for `Authorization: Bearer` on /api/payer/receipts.' }),
        expiresAt: z.number().int().meta({ description: 'Expiry as Unix seconds.' }),
      }),
    },
    ...errors(400, 401, 429, 503),
  },
});

export const refreshAuthSession = defineRoute({
  method: 'post',
  path: '/api/auth/refresh',
  operationId: 'refreshAuthSession',
  summary: 'Exchange a refresh token for a new access and refresh token',
  description: 'The previous access and refresh tokens stop working. Reusing an old refresh token revokes the session.',
  tags: TAGS,
  body: z.object({
    refreshToken: z.unknown().optional().meta({ description: 'The refresh token from the last token or refresh response.' }),
  }),
  responses: {
    200: { description: 'New session tokens.', schema: sessionTokens },
    ...errors(401, 429, 503),
  },
});

export const logoutAuthSession = defineRoute({
  method: 'post',
  path: '/api/auth/logout',
  operationId: 'logoutAuthSession',
  summary: 'Revoke the bearer session',
  tags: TAGS,
  headers: BEARER,
  responses: {
    200: { description: 'The session is revoked.', schema: z.object({ ok: z.literal(true) }) },
    ...errors(401, 503),
  },
});

export const logoutAllAuthSessions = defineRoute({
  method: 'post',
  path: '/api/auth/logout-all',
  operationId: 'logoutAllAuthSessions',
  summary: 'Revoke every session of the signed-in seller',
  tags: TAGS,
  headers: BEARER,
  responses: {
    200: {
      description: 'All sessions of the account are revoked.',
      schema: z.object({ ok: z.literal(true), revoked: z.number().int() }),
    },
    ...errors(401, 503),
  },
});

export const listAuthSessions = defineRoute({
  method: 'get',
  path: '/api/auth/sessions',
  operationId: 'listAuthSessions',
  summary: 'List the active sessions of the signed-in seller',
  tags: TAGS,
  headers: BEARER,
  responses: {
    200: {
      description: 'Active sessions, newest first. No token material is returned.',
      schema: z.object({
        sessions: z.array(z.object({
          id: z.string().meta({ description: 'Session id (stable across refreshes).' }),
          issuedAt: z.number().int(),
          expiresAt: z.number().int().meta({ description: 'Refresh token expiry as Unix seconds.' }),
          lastSeen: z.number().int(),
          current: z.boolean(),
        })),
      }),
    },
    ...errors(401, 503),
  },
});
