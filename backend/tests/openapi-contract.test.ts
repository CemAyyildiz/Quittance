/**
 * openapi-contract.test.ts (issue #1280)
 *
 * 1. Every Express route the MVP app registers has a route definition (and
 *    therefore an OpenAPI operation); every definition is actually served.
 * 2. The main flows, driven over HTTP with Horizon mocked, only send bodies
 *    that match the schema declared for their status (the registration
 *    helper records mismatches under NODE_ENV=test).
 * 3. Errors use the uniform envelope, and the committed backend/openapi.json
 *    is what the definitions generate (also served at /api/openapi.json).
 */
import { readFileSync } from 'fs';
import path from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { sellerAuthorization } from './seller-session-fixture';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const TX_HASH = 'c'.repeat(64);
/** The seller session header for SELLER. */
const AUTH = () => sellerAuthorization(SELLER);

const getTransaction = vi.fn();
vi.mock('../src/services/stellar.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/stellar.service')>();
  return {
    ...actual,
    default: {
      ...actual.default,
      getTransaction: (hash: string) => getTransaction(hash),
      checkHorizonHealth: async () => ({ reachable: true, latestLedger: 1 }),
    },
  };
});

const { default: app } = await import('../src/app');
const { default: memoryStorage } = await import('../src/storage/memory-storage');
const { allRouteDefinitions } = await import('../src/routes/definitions');
const { getContractViolations, getExercisedResponses, routeKey } = await import('../src/routes/define-route');
const { serializeOpenApiDocument } = await import('../src/openapi/build-document');

/**
 * Routes allowed to exist without a definition. /metrics (#1278) and the
 * live/ready probes (#1279) have definitions. The routes below landed beside
 * this work and still need one: server-sent event streams (#1259), the binary
 * proof PDF and its signed link (#1262), and the email unsubscribe and
 * preference routes (#1261).
 */
const PENDING_DEFINITION_ALLOWLIST = new Set<string>([
  'GET /api/invoices/:id/events',
  'GET /api/events',
  'GET /api/invoices/:id/proof.pdf',
  'POST /api/invoices/:id/proof-link',
  'GET /api/email/unsubscribe',
  'POST /api/email/unsubscribe',
  'GET /api/email/preferences',
  'PUT /api/email/preferences',
]);

/** Mount prefix of a router layer, from Express 4's generated regexp. */
function mountPath(layer: any): string {
  const source: string = layer.regexp?.source ?? '';
  if (source === '^\\/?(?=\\/|$)' || layer.regexp?.fast_slash) return '';
  return source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\\\//g, '/');
}

/** Walks app._router.stack (and mounted routers) into "METHOD /path" keys. */
function expressRoutes(stack: any[], prefix = ''): string[] {
  const keys: string[] = [];
  for (const layer of stack) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) {
        keys.push(routeKey(method, prefix + layer.route.path));
      }
    } else if (layer.name === 'router' && layer.handle?.stack) {
      keys.push(...expressRoutes(layer.handle.stack, prefix + mountPath(layer)));
    }
  }
  return keys;
}

function horizonPayment(memo: string, amount: string) {
  return {
    transaction: {
      successful: true,
      memo,
      memo_type: 'text',
      source_account: PAYER,
      ledger_sequence: 4242,
      created_at: new Date().toISOString(),
      preconditions: { timebounds: { max_time: String(Math.floor(Date.now() / 1000) + 3600) } },
    },
    operations: [{ type: 'payment', to: SELLER, from: PAYER, amount, asset_type: 'native' }],
  };
}

async function createInvoice(extra: Record<string, unknown> = {}) {
  const res = await request(app)
    .post('/api/invoices')
    .set('Authorization', AUTH())
    .send({ amount: 2.5, sellerPublicKey: SELLER, customerEmail: 'ada@example.com', description: 'Design', ...extra });
  expect(res.status).toBe(201);
  return res.body.data.invoice as { id: string; memo: string };
}

beforeEach(() => {
  memoryStorage.clear();
  getTransaction.mockReset();
});

describe('route definitions cover the Express app', () => {
  const definitionKeys = new Set(allRouteDefinitions.map((d) => routeKey(d.method, d.path)));
  const routes = expressRoutes((app as any)._router.stack);

  it('every registered route has a definition', () => {
    const undefinedRoutes = routes.filter(
      (key) => !definitionKeys.has(key) && !PENDING_DEFINITION_ALLOWLIST.has(key),
    );
    expect(undefinedRoutes).toEqual([]);
    expect(routes.length).toBeGreaterThanOrEqual(25);
  });

  it('every definition is served by the app', () => {
    const served = new Set(routes);
    expect([...definitionKeys].filter((key) => !served.has(key))).toEqual([]);
  });
});

describe('responses match the declared schemas', () => {
  it('create -> get -> list -> stats -> payment-info -> verify -> history', async () => {
    const invoice = await createInvoice();

    const publicView = await request(app).get(`/api/invoices/${invoice.id}`);
    expect(publicView.status).toBe(200);
    expect(publicView.body.data.customerEmail).toBeUndefined();
    const ownerView = await request(app).get(`/api/invoices/${invoice.id}`).set('Authorization', AUTH());
    expect(ownerView.body.data.customerEmail).toBe('ada@example.com');

    expect((await request(app).get('/api/invoices').set('Authorization', AUTH()).query({ status: 'pending', createdFrom: '2020-01-01' })).status).toBe(200);
    expect((await request(app).get('/api/invoices/stats').set('Authorization', AUTH())).status).toBe(200);
    expect((await request(app).get(`/api/invoices/${invoice.id}/payment-info`)).status).toBe(200);

    getTransaction.mockResolvedValue(horizonPayment(invoice.memo, '2.5000000'));
    const verified = await request(app).post(`/api/invoices/${invoice.id}/verify`).send({ txHash: TX_HASH });
    expect(verified.status).toBe(200);
    expect(verified.body.data.status).toBe('PAID');

    const history = await request(app).get(`/api/invoices/${invoice.id}/history`).set('Authorization', AUTH());
    expect(history.status).toBe(200);
    expect((await request(app).get(`/api/invoices/${invoice.id}/proof-digest`).set('Authorization', AUTH())).status).toBe(200);

    // Re-verifying a paid invoice is a declared 400.
    const again = await request(app).post(`/api/invoices/${invoice.id}/verify`).send({ txHash: TX_HASH });
    expect(again.status).toBe(400);
    expect(again.body.code).toBe('INVOICE_ALREADY_PAID');
  });

  it('seller actions: duplicate, extend expiry, cancel, uncollectible, export, import', async () => {
    const invoice = await createInvoice();
    const dup = await request(app).post(`/api/invoices/${invoice.id}/duplicate`).set('Authorization', AUTH()).send({});
    expect(dup.status).toBe(201);

    const later = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    expect((await request(app).post(`/api/invoices/${invoice.id}/extend-expiry`).set('Authorization', AUTH()).send({ expiresAt: later })).status).toBe(200);
    expect((await request(app).post(`/api/invoices/${invoice.id}/cancel`).set('Authorization', AUTH())).status).toBe(200);
    expect((await request(app).post(`/api/invoices/${dup.body.data.invoice.id}/uncollectible`).set('Authorization', AUTH())).status).toBe(200);

    const backup = await request(app).get('/api/invoices/export').set('Authorization', AUTH());
    expect(backup.status).toBe(200);
    expect(backup.headers['content-disposition']).toContain('attachment');
    const csv = await request(app).get('/api/invoices/export.csv').set('Authorization', AUTH()).query({ status: 'all' });
    expect(csv.headers['content-type']).toContain('text/csv');

    memoryStorage.clear();
    const imported = await request(app).post('/api/invoices/import').set('Authorization', AUTH()).send(backup.body);
    expect(imported.status).toBe(200);
    expect(imported.body.data.imported).toBe(2);
  });

  it('system routes', async () => {
    expect((await request(app).get('/')).status).toBe(200);
    expect((await request(app).get('/api/health')).status).toBe(200);
    expect((await request(app).get('/api/health/detail')).status).toBe(200);
    expect((await request(app).get('/api/stellar/account?publicKey=EXAMPLE')).status).toBe(400);
  });

  it('error responses use the uniform envelope and keep legacy codes', async () => {
    const missing = await request(app).get('/api/invoices/nope').set('x-request-id', 'contract-404');
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({
      success: false,
      code: 'INVOICE_NOT_FOUND',
      error: 'Invoice not found',
      requestId: 'contract-404',
    });

    const noHash = await request(app).post('/api/invoices/x/verify').send({});
    expect(noHash.body).toMatchObject({ success: false, code: 'TX_HASH_REQUIRED' });
    expect(typeof noHash.body.requestId).toBe('string');

    const invalid = await request(app).post('/api/invoices').set('Authorization', AUTH()).send({ amount: -1, sellerPublicKey: SELLER });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ success: false, code: 'VALIDATION_FAILED', error: 'Validation failed' });
    expect(invalid.body.fields.amount).toBeDefined();

    // Seller routes need a session; a seller key in the query is not one.
    const noSession = await request(app).get('/api/invoices/stats').query({ sellerPublicKey: SELLER }).set('x-request-id', 'contract-401');
    expect(noSession.status).toBe(401);
    expect(noSession.body).toEqual({
      success: false,
      code: 'SESSION_REQUIRED',
      error: 'A seller session is required',
      requestId: 'contract-401',
    });

    // Another seller's invoice is answered like a missing one.
    const notOwner = await request(app)
      .get(`/api/invoices/${(await createInvoice()).id}/history`)
      .set('Authorization', sellerAuthorization(PAYER))
      .set('x-request-id', 'contract-foreign');
    expect(notOwner.status).toBe(404);
    expect(notOwner.body).toEqual({
      success: false,
      code: 'INVOICE_NOT_FOUND',
      error: 'Invoice not found',
      requestId: 'contract-foreign',
    });

    const unknown = await request(app).get('/api/nope');
    expect(unknown.body).toMatchObject({ success: false, code: 'ENDPOINT_NOT_FOUND' });
  });

  it('recorded no contract violations', () => {
    expect(getContractViolations()).toEqual([]);
    // The main flows really went through the checker.
    for (const exercised of ['createInvoice 201', 'getInvoice 200', 'verifyPayment 200', 'verifyPayment 400', 'listInvoices 200']) {
      expect(getExercisedResponses().has(exercised)).toBe(true);
    }
  });
});

describe('OpenAPI document', () => {
  it('committed backend/openapi.json is up to date (run npm run openapi:generate)', () => {
    const committed = readFileSync(path.join(__dirname, '..', 'openapi.json'), 'utf8');
    expect(committed).toBe(serializeOpenApiDocument());
  });

  it('is served at GET /api/openapi.json with examples for the main flows', async () => {
    const res = await request(app).get('/api/openapi.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.1.0');
    expect(res.body.paths['/api/invoices'].post.requestBody.content['application/json'].example).toBeDefined();
    expect(res.body.paths['/api/invoices/{id}'].get.responses['200'].content['application/json'].example).toBeDefined();
    expect(res.body.paths['/api/invoices/{id}/verify'].post.responses['200'].content['application/json'].example).toBeDefined();
    expect(Object.keys(res.body.paths['/api/invoices/export.csv'].get.responses['200'].content)).toEqual(['text/csv']);
  });
});
