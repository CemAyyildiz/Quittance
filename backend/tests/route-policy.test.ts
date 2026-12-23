/**
 * route-policy.test.ts (issue #1313)
 *
 * Checks that the policy table, the Express router stack and the runtime
 * authorization agree.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Server } from 'http';
import { ROUTE_POLICIES, openApiSecurityForPolicy } from '../src/http/route-policy';
import {
  assertRoutePolicyCoverage,
  collectRegisteredRoutes,
  registerRoute,
} from '../src/http/authorize';
import { createSellerSessionToken } from '../src/http/seller-session';

const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');

const SELLER_A = 'G' + 'A'.repeat(55);
const SELLER_B = 'G' + 'B'.repeat(55);
const SECRET = 'test-session-secret';

let server: Server;
let baseUrl: string;

function tokenFor(sellerPublicKey: string): string {
  return createSellerSessionToken(sellerPublicKey, { secret: SECRET });
}

async function call(
  method: string,
  urlPath: string,
  options: { seller?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = {};
  if (options.seller) {
    headers.authorization = `Bearer ${tokenFor(options.seller)}`;
  }
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body, headers: response.headers };
}

function seedInvoice(sellerPublicKey: string) {
  return memoryStorage.createInvoice({
    sellerPublicKey,
    amount: 10,
    assetCode: 'XLM',
    memo: `POLICY-${Math.random().toString(36).slice(2)}`,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  });
}

beforeEach(async () => {
  process.env.SELLER_SESSION_SECRET = SECRET;
  memoryStorage.clear();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
});

describe('route policy table', () => {
  it('matches the registered Express router stack exactly', () => {
    const registered = collectRegisteredRoutes(app)
      .map((route) => `${route.method} ${route.path}`)
      .sort();
    const declared = ROUTE_POLICIES.map((route) => `${route.method} ${route.path}`).sort();

    expect(registered).toEqual(declared);
    expect(() => assertRoutePolicyCoverage(app)).not.toThrow();
  });

  it('fails the startup assertion when a route has no policy', () => {
    const rogue = express();
    rogue.get('/not-in-the-table', (_req, res) => {
      res.json({ ok: true });
    });

    expect(() => assertRoutePolicyCoverage(rogue)).toThrow(/registered without policy/);
  });

  it('refuses to register a route id that has no policy', () => {
    const fresh = express();
    expect(() => registerRoute(fresh, 'missingRouteId', (_req, res) => res.end())).toThrow(
      /not declared/,
    );
  });

  it('does not register dev-only routes in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const fresh = express();
    registerRoute(fresh, 'simulatePayment', (_req, res) => res.end());
    registerRoute(fresh, 'getStellarAccount', (_req, res) => res.end());

    expect(collectRegisteredRoutes(fresh)).toEqual([]);
  });

  it('keeps every policy budget defined', () => {
    for (const route of ROUTE_POLICIES) {
      expect(typeof route.budget).toBe('number');
      expect(route.budget).toBeGreaterThan(0);
    }
  });

  it('produces OpenAPI security requirements from the policy', () => {
    for (const route of ROUTE_POLICIES) {
      const expected =
        route.policy === 'seller-owner' || route.policy === 'seller-any'
          ? [{ sellerSession: [] }]
          : [];
      expect(openApiSecurityForPolicy(route.policy)).toEqual(expected);
    }
  });

  it('openapi-mvp.yaml security matches the policy table', () => {
    const yaml = fs.readFileSync(path.resolve(__dirname, '..', 'openapi-mvp.yaml'), 'utf8');
    const blocks = yaml.split(/operationId: /).slice(1);
    for (const route of ROUTE_POLICIES) {
      const block = blocks.find((entry) => entry.startsWith(route.id));
      expect(block, `missing operationId ${route.id}`).toBeTruthy();
      const security = openApiSecurityForPolicy(route.policy);
      const expectedLine =
        security.length === 0 ? 'security: []' : 'security: [{ sellerSession: [] }]';
      const header = block!.split('responses:')[0];
      expect(header, `security mismatch for ${route.id}`).toContain(expectedLine);
    }
  });
});

describe('authorize middleware', () => {
  const sellerOwnerRoutes = ROUTE_POLICIES.filter((route) => route.policy === 'seller-owner');

  it('declares at least one seller-owner route', () => {
    expect(sellerOwnerRoutes.length).toBeGreaterThan(0);
  });

  for (const route of sellerOwnerRoutes) {
    it(`${route.method} ${route.path}: 401 without session, 404 for foreign seller`, async () => {
      const invoice = seedInvoice(SELLER_A);
      const concretePath = route.path.replace(':id', invoice.id);

      const anonymous = await call(route.method, concretePath);
      expect(anonymous.status).toBe(401);
      expect(anonymous.body.code).toBe('UNAUTHORIZED');

      const foreign = await call(route.method, concretePath, { seller: SELLER_B });
      expect(foreign.status).toBe(404);
      expect(foreign.body.code).toBe('INVOICE_NOT_FOUND');
    });
  }

  it('lets the owning seller reach seller-owner routes', async () => {
    const historyInvoice = seedInvoice(SELLER_A);
    const history = await call('GET', `/api/invoices/${historyInvoice.id}/history`, {
      seller: SELLER_A,
    });
    expect(history.status).toBe(200);

    const cancelInvoice = seedInvoice(SELLER_A);
    const cancel = await call('POST', `/api/invoices/${cancelInvoice.id}/cancel`, {
      seller: SELLER_A,
      body: {},
    });
    expect(cancel.status).toBe(200);

    const uncollectibleInvoice = seedInvoice(SELLER_A);
    const uncollectible = await call(
      'POST',
      `/api/invoices/${uncollectibleInvoice.id}/uncollectible`,
      { seller: SELLER_A, body: {} },
    );
    expect(uncollectible.status).toBe(200);

    const duplicateInvoice = seedInvoice(SELLER_A);
    const duplicate = await call('POST', `/api/invoices/${duplicateInvoice.id}/duplicate`, {
      seller: SELLER_A,
      body: {},
    });
    expect(duplicate.status).toBe(201);
  });

  it('answers 404 for a missing invoice with a session', async () => {
    const response = await call('POST', '/api/invoices/does-not-exist/cancel', {
      seller: SELLER_A,
    });
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('INVOICE_NOT_FOUND');
  });

  it('requires a session for seller-any routes', async () => {
    const list = await call('GET', '/api/invoices');
    expect(list.status).toBe(401);
    expect(list.body.code).toBe('UNAUTHORIZED');

    const stats = await call('GET', '/api/invoices/stats');
    expect(stats.status).toBe(401);

    const create = await call('POST', '/api/invoices', {
      body: { amount: 10, sellerPublicKey: SELLER_A },
    });
    expect(create.status).toBe(401);
  });

  it('does not block CORS preflight OPTIONS requests', async () => {
    const invoice = seedInvoice(SELLER_A);
    const response = await fetch(`${baseUrl}/api/invoices/${invoice.id}/cancel`, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://localhost:3000',
        'access-control-request-method': 'POST',
      },
    });
    expect(response.status).not.toBe(401);
    expect(response.status).toBeLessThan(300);
  });

  it('scopes seller-any list to the session seller, not the query key', async () => {
    seedInvoice(SELLER_A);
    seedInvoice(SELLER_B);
    const response = await call('GET', `/api/invoices?sellerPublicKey=${SELLER_A}`, {
      seller: SELLER_B,
    });
    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0].sellerPublicKey).toBe(SELLER_B);
  });

  it('ignores an invalid session token on public routes', async () => {
    const response = await fetch(`${baseUrl}/api/health`, {
      headers: { authorization: 'Bearer not-a-token' },
    });
    expect(response.status).toBe(200);
  });
});
