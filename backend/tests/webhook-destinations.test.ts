/**
 * Per-seller webhook destination tests (issue #1258).
 * Runs over HTTP against the Express app with a stubbed outbound transport.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Server } from 'http';
import { sellerHeaders } from './seller-session-fixture';
import { clearRateLimitStore } from '../src/middleware/rate-limit-stub';
import { resetConfigForTests } from '../src/config/env';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const OTHER_SELLER = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const TX_HASH = 'd'.repeat(64);

const getTransaction = vi.fn();

vi.mock('../src/services/stellar.service', () => ({
  default: {
    getTransaction: (hash: string) => getTransaction(hash),
  },
}));

const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');
const { waitForWebhookDeliveries, verifyWebhookSignature, enqueueWebhookEvent } =
  await import('../src/services/webhook.service');
const { setWebhookTransportForTests } = await import('../src/services/webhook-transport');
const { setWebhookResolverForTests } = await import('../src/services/webhook-url-guard');

const originalEnv = { ...process.env };

let server: Server;
let baseUrl: string;
let outbound: Array<{
  url: string;
  pinnedIp?: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  maxResponseBytes?: number;
}>;
let outboundHandler: (req: (typeof outbound)[number]) => { ok: boolean; statusCode?: number; error?: string };
let memoCounter = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function call(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  session: string | null = SELLER,
) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: sellerHeaders(session ?? undefined, body !== undefined),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let parsed: any = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed, headers: response.headers };
}

function seedInvoice(overrides: Record<string, unknown> = {}) {
  memoCounter += 1;
  return memoryStorage.createInvoice({
    sellerPublicKey: SELLER,
    amount: 5,
    assetCode: 'XLM',
    memo: `DEST-${memoCounter}`,
    customerEmail: 'customer@example.com',
    customerName: 'Hidden Customer',
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    ...overrides,
  });
}

function horizonTx(memo: string) {
  return {
    transaction: {
      successful: true,
      memo,
      memo_type: 'text',
      source_account: PAYER,
      ledger_sequence: 1,
      created_at: new Date().toISOString(),
      preconditions: { timebounds: { max_time: String(Math.floor(Date.now() / 1000) + 3600) } },
    },
    operations: [
      { type: 'payment', to: SELLER, from: PAYER, amount: '5.0000000', asset_type: 'native' },
    ],
  };
}

async function verifyInvoice(invoiceId: string, txHash: string = TX_HASH) {
  return call('POST', `/api/invoices/${invoiceId}/verify`, { txHash });
}

async function drainUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await waitForWebhookDeliveries();
    if (await predicate()) return;
    await sleep(20);
  }
  await waitForWebhookDeliveries();
}

async function createDestination(
  overrides: Record<string, unknown> = {},
  session: string | null = SELLER,
) {
  return call('POST', '/api/webhooks/destinations', {
    url: 'https://93.184.216.34/hook',
    description: 'Primary receiver',
    ...overrides,
  }, session);
}

beforeEach(async () => {
  memoryStorage.clear();
  clearRateLimitStore();
  memoCounter = 0;
  outbound = [];
  outboundHandler = () => ({ ok: true, statusCode: 200 });
  getTransaction.mockReset();
  setWebhookResolverForTests(async () => ['93.184.216.34']);
  setWebhookTransportForTests(async (req) => {
    outbound.push(req);
    return outboundHandler(req);
  });

  delete process.env.WEBHOOK_URL;
  delete process.env.WEBHOOK_SECRET;
  delete process.env.API_PUBLIC_URL;
  delete process.env.WEBHOOK_MAX_DESTINATIONS_PER_SELLER;
  delete process.env.WEBHOOK_AUTO_DISABLE_FAILURES;
  delete process.env.WEBHOOK_RETRY_BASE_MS;
  delete process.env.WEBHOOK_MAX_BACKOFF_MS;
  delete process.env.WEBHOOK_MAX_ATTEMPTS;
  delete process.env.WEBHOOK_RETRY_HORIZON_MS;
  resetConfigForTests();

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await waitForWebhookDeliveries();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  setWebhookTransportForTests(null);
  setWebhookResolverForTests(null);
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigForTests();
  vi.restoreAllMocks();
});

describe('per-seller webhook destinations', () => {
  it('rate limits seller admin endpoints with retry headers', async () => {
    for (let i = 0; i < 60; i += 1) {
      const response = await call('GET', '/api/webhooks/destinations');
      expect(response.status).toBe(200);
    }

    const limited = await call('GET', '/api/webhooks/destinations');
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('RATE_LIMITED');
    expect(Number(limited.body.retryAfter)).toBeGreaterThan(0);
    expect(limited.headers.get('Retry-After')).toBeTruthy();
    expect(limited.headers.get('X-RateLimit-Limit')).toBe('60');
    expect(limited.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(limited.headers.get('X-RateLimit-Reset')).toBeTruthy();
  });

  it('creates, lists, updates and deletes destinations scoped to the seller', async () => {
    const created = await createDestination({ eventTypes: ['invoice.paid'] });
    expect(created.status).toBe(201);
    expect(created.body.success).toBe(true);
    const destination = created.body.data;
    expect(destination.sellerPublicKey).toBe(SELLER);
    expect(destination.url).toBe('https://93.184.216.34/hook');
    expect(destination.description).toBe('Primary receiver');
    expect(destination.enabled).toBe(true);
    expect(destination.eventTypes).toEqual(['invoice.paid']);
    expect(destination.pinnedIp).toBe('93.184.216.34');
    expect(destination.secret).toMatch(/^whsec_[0-9a-f]{48}$/);

    const listed = await call('GET', '/api/webhooks/destinations');
    expect(listed.status).toBe(200);
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0].secret).toBeUndefined();
    expect(listed.body.data[0].hasSecret).toBe(true);

    const outsiderList = await call('GET', '/api/webhooks/destinations', undefined, OTHER_SELLER);
    expect(outsiderList.body.data).toHaveLength(0);

    const missingAuth = await call('GET', '/api/webhooks/destinations', undefined, null);
    expect(missingAuth.status).toBe(401);
    expect(missingAuth.body.code).toBe('SESSION_REQUIRED');

    const outsiderPatch = await call('PATCH', `/api/webhooks/destinations/${destination.id}`, {
      sellerPublicKey: SELLER,
      description: 'hijack',
    }, OTHER_SELLER);
    expect(outsiderPatch.status).toBe(404);

    const updated = await call('PATCH', `/api/webhooks/destinations/${destination.id}`, {
      description: 'Updated receiver',
      eventTypes: ['invoice.paid', 'invoice.refunded'],
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data.description).toBe('Updated receiver');
    expect(updated.body.data.eventTypes).toEqual(['invoice.paid', 'invoice.refunded']);
    expect(updated.body.data.secret).toBeUndefined();

    const outsiderDelete = await call(
      'DELETE',
      `/api/webhooks/destinations/${destination.id}`,
      undefined,
      OTHER_SELLER,
    );
    expect(outsiderDelete.status).toBe(404);

    const deleted = await call(
      'DELETE',
      `/api/webhooks/destinations/${destination.id}`,
    );
    expect(deleted.status).toBe(200);
    const afterDelete = await call('GET', '/api/webhooks/destinations');
    expect(afterDelete.body.data).toHaveLength(0);
  });

  it('rejects insecure and SSRF URLs', async () => {
    const cases: Array<[string, string]> = [
      ['http://93.184.216.34/hook', 'insecure_scheme'],
      ['https://127.0.0.1/hook', 'blocked_address'],
      ['https://169.254.169.254/latest/meta-data', 'blocked_address'],
      ['https://10.0.0.1/hook', 'blocked_address'],
      ['https://2130706433/hook', 'blocked_address'],
      ['https://[::ffff:127.0.0.1]/hook', 'blocked_address'],
      ['https://localhost/hook', 'blocked_host'],
    ];
    for (const [url, code] of cases) {
      const response = await createDestination({ url });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('INVALID_WEBHOOK_URL');
      expect(response.body.error.toLowerCase()).toMatch(
        code === 'blocked_host' ? /blocked host/ : /https|private|reserved/,
      );
    }

    // Hostname resolving to a private address is also rejected.
    setWebhookResolverForTests(async () => ['192.168.0.10']);
    const rebinding = await createDestination({ url: 'https://evil.example.com/hook' });
    expect(rebinding.status).toBe(400);
    expect(rebinding.body.code).toBe('INVALID_WEBHOOK_URL');

    // The API's own URL is rejected.
    process.env.API_PUBLIC_URL = 'https://api.quittance.example';
    resetConfigForTests();
    setWebhookResolverForTests(async () => ['93.184.216.34']);
    const self = await createDestination({ url: 'https://api.quittance.example/hook' });
    expect(self.status).toBe(400);
    expect(self.body.error).toContain('API itself');
  });

  it('enforces a per-seller destination cap', async () => {
    process.env.WEBHOOK_MAX_DESTINATIONS_PER_SELLER = '2';
    resetConfigForTests();
    const first = await createDestination({ url: 'https://93.184.216.34/one' });
    const second = await createDestination({ url: 'https://93.184.216.34/two' });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const third = await createDestination({ url: 'https://93.184.216.34/three' });
    expect(third.status).toBe(409);
    expect(third.body.code).toBe('WEBHOOK_DESTINATION_LIMIT_REACHED');

    // The cap is per seller.
    const other = await createDestination({
      url: 'https://93.184.216.34/other',
    }, OTHER_SELLER);
    expect(other.status).toBe(201);
  });

  it('delivers only subscribed events with a versioned payload excluding customer email', async () => {
    const paidOnly = await createDestination({ eventTypes: ['invoice.paid'] });
    const createdOnly = await createDestination({
      url: 'https://93.184.216.34/created',
      eventTypes: ['invoice.created'],
    });
    expect(paidOnly.status).toBe(201);
    expect(createdOnly.status).toBe(201);

    const invoice = seedInvoice();
    await enqueueWebhookEvent('invoice.created', invoice);
    await waitForWebhookDeliveries();
    expect(outbound).toHaveLength(1);
    expect(JSON.parse(outbound[0].body).type).toBe('invoice.created');
    expect(outbound[0].url).toBe('https://93.184.216.34/created');

    outbound = [];
    getTransaction.mockResolvedValue(horizonTx(invoice.memo));
    const verified = await verifyInvoice(invoice.id);
    expect(verified.status).toBe(200);
    await waitForWebhookDeliveries();

    expect(outbound).toHaveLength(1);
    const request = outbound[0];
    expect(request.url).toBe('https://93.184.216.34/hook');
    expect(request.pinnedIp).toBe('93.184.216.34');

    const payload = JSON.parse(request.body);
    expect(payload).toMatchObject({
      type: 'invoice.paid',
      version: 1,
      data: { invoice: { id: invoice.id, status: 'PAID' } },
    });
    expect(payload.data.invoice.customerEmail).toBeUndefined();
    expect(payload.data.invoice.customerName).toBeUndefined();
    expect(request.body).not.toContain('customer@example.com');
    expect(request.body).not.toContain('Hidden Customer');
    expect(request.headers['x-quittance-event']).toBe('invoice.paid');
    expect(request.headers['x-quittance-event-id']).toBe(payload.id);
    expect(request.headers['x-quittance-attempt']).toBe('1');
    const timestamp = request.headers['x-quittance-timestamp'];
    const secret = paidOnly.body.data.secret;
    expect(request.headers['x-quittance-signature-version']).toBe('v1');
    expect(request.headers['x-quittance-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(request.headers['x-quittance-signature-v1']).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(
      verifyWebhookSignature(
        request.headers['x-quittance-signature-v1'],
        request.body,
        timestamp,
        secret,
      ),
    ).toBe(true);

    const deliveries = await call(
      'GET',
      `/api/webhooks/deliveries?invoiceId=${invoice.id}`,
    );
    expect(deliveries.status).toBe(200);
    const paidDelivery = deliveries.body.data.find((row: any) => row.type === 'invoice.paid');
    expect(paidDelivery).toBeTruthy();
    expect(paidDelivery.destinationId).toBe(paidOnly.body.data.id);
    expect(paidDelivery.status).toBe('delivered');
    expect(paidDelivery.attempts).toBe(1);
  });

  it('supports secret rotation with dual signatures during the overlap window', async () => {
    const created = await createDestination({ eventTypes: ['invoice.paid'] });
    const destination = created.body.data;
    const oldSecret = destination.secret;

    const rotated = await call(
      'POST',
      `/api/webhooks/destinations/${destination.id}/rotate-secret`,
      { overlapSeconds: 3600 },
    );
    expect(rotated.status).toBe(200);
    const newSecret = rotated.body.data.secret;
    expect(newSecret).toMatch(/^whsec_/);
    expect(newSecret).not.toBe(oldSecret);
    expect(rotated.body.data.previousSecret).toBeUndefined();
    expect(new Date(rotated.body.data.previousSecretExpiresAt).getTime()).toBeGreaterThan(
      Date.now(),
    );

    // Listing still never reveals either secret.
    const listed = await call('GET', '/api/webhooks/destinations');
    expect(JSON.stringify(listed.body)).not.toContain(newSecret);
    expect(JSON.stringify(listed.body)).not.toContain(oldSecret);

    const invoice = seedInvoice();
    await waitForWebhookDeliveries(); // invoice.created not subscribed
    outbound = [];
    getTransaction.mockResolvedValue(horizonTx(invoice.memo));
    await verifyInvoice(invoice.id);
    await waitForWebhookDeliveries();

    expect(outbound).toHaveLength(1);
    const { headers, body } = outbound[0];
    const timestamp = headers['x-quittance-timestamp'];
    const signatureHeader = headers['x-quittance-signature-v1'];
    expect(headers['x-quittance-signature']).toMatch(/^sha256=[0-9a-f]{64}(,sha256=[0-9a-f]{64})?$/);
    const parts = signatureHeader.split(',');
    expect(parts).toHaveLength(2);
    expect(verifyWebhookSignature(signatureHeader, body, timestamp, oldSecret)).toBe(true);
    expect(verifyWebhookSignature(signatureHeader, body, timestamp, newSecret)).toBe(true);

    // Rotating with zero overlap removes the old signature immediately.
    const rotatedAgain = await call(
      'PATCH',
      `/api/webhooks/destinations/${destination.id}`,
      { rotateSecret: true, overlapSeconds: 0 },
    );
    expect(rotatedAgain.status).toBe(200);
    const newestSecret = rotatedAgain.body.data.secret;
    expect(newestSecret).not.toBe(newSecret);

    const invoice2 = seedInvoice();
    await waitForWebhookDeliveries();
    outbound = [];
    getTransaction.mockResolvedValue(horizonTx(invoice2.memo));
    await verifyInvoice(invoice2.id, 'c'.repeat(64));
    await waitForWebhookDeliveries();

    expect(outbound).toHaveLength(1);
    const header2 = outbound[0].headers['x-quittance-signature-v1'];
    expect(header2.split(',')).toHaveLength(1);
    expect(
      verifyWebhookSignature(
        header2,
        outbound[0].body,
        outbound[0].headers['x-quittance-timestamp'],
        newestSecret,
      ),
    ).toBe(true);
    expect(
      verifyWebhookSignature(
        header2,
        outbound[0].body,
        outbound[0].headers['x-quittance-timestamp'],
        newSecret,
      ),
    ).toBe(false);
  });

  it('sends a signed test delivery with the configured deadline and response cap', async () => {
    process.env.WEBHOOK_TIMEOUT_MS = '250';
    process.env.WEBHOOK_MAX_RESPONSE_BYTES = '1024';
    resetConfigForTests();
    const created = await createDestination();
    const destination = created.body.data;

    const tested = await call('POST', `/api/webhooks/destinations/${destination.id}/test`);
    expect(tested.status).toBe(200);
    expect(tested.body.data.delivered).toBe(true);
    expect(tested.body.data.statusCode).toBe(200);
    expect(outbound).toHaveLength(1);
    expect(outbound[0].timeoutMs).toBe(250);
    expect(outbound[0].maxResponseBytes).toBe(1024);

    const payload = JSON.parse(outbound[0].body);
    expect(payload).toMatchObject({ type: 'webhook.test', version: 1 });
    expect(payload.id).toBe(tested.body.data.eventId);
    expect(outbound[0].headers['x-quittance-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(outbound[0].headers['x-quittance-signature-v1']).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(
      verifyWebhookSignature(
        outbound[0].headers['x-quittance-signature-v1'],
        outbound[0].body,
        outbound[0].headers['x-quittance-timestamp'],
        destination.secret,
      ),
    ).toBe(true);
    expect(
      verifyWebhookSignature(
        outbound[0].headers['x-quittance-signature'],
        outbound[0].body,
        outbound[0].headers['x-quittance-timestamp'],
        destination.secret,
      ),
    ).toBe(true);

    const outsider = await call(
      'POST',
      `/api/webhooks/destinations/${destination.id}/test`,
      undefined,
      OTHER_SELLER,
    );
    expect(outsider.status).toBe(404);
  });

  it('auto-disables after sustained failures and re-enables explicitly', async () => {
    process.env.WEBHOOK_AUTO_DISABLE_FAILURES = '2';
    process.env.WEBHOOK_MAX_ATTEMPTS = '2';
    process.env.WEBHOOK_RETRY_BASE_MS = '5';
    process.env.WEBHOOK_MAX_BACKOFF_MS = '10';
    process.env.WEBHOOK_RETRY_HORIZON_MS = '60000';
    resetConfigForTests();

    const created = await createDestination({ eventTypes: ['invoice.paid'] });
    const destination = created.body.data;
    outboundHandler = () => ({ ok: false, statusCode: 500, error: 'http_500' });

    const invoice = seedInvoice();
    await waitForWebhookDeliveries();
    outbound = [];
    getTransaction.mockResolvedValue(horizonTx(invoice.memo));
    await verifyInvoice(invoice.id);

    // Wait until the destination is auto-disabled and the delivery dead-lettered.
    await drainUntil(() => {
      const current = memoryStorage.getWebhookDestinationById(destination.id);
      return Boolean(current && !current.enabled && current.autoDisabledAt);
    });

    const disabled = memoryStorage.getWebhookDestinationById(destination.id)!;
    expect(disabled.enabled).toBe(false);
    expect(disabled.autoDisabledAt).toBeInstanceOf(Date);
    expect(disabled.consecutiveFailures).toBeGreaterThanOrEqual(2);

    const listed = await call('GET', '/api/webhooks/destinations');
    expect(listed.body.data[0].enabled).toBe(false);
    expect(new Date(listed.body.data[0].autoDisabledAt).getTime()).toBeGreaterThan(0);

    const testWhileDisabled = await call(
      'POST',
      `/api/webhooks/destinations/${destination.id}/test`,
    );
    expect(testWhileDisabled.status).toBe(400);
    expect(testWhileDisabled.body.code).toBe('DESTINATION_DISABLED');

    // New events are dead-lettered while disabled, with no request.
    const invoice2 = seedInvoice();
    await waitForWebhookDeliveries();
    outbound = [];
    getTransaction.mockResolvedValue(horizonTx(invoice2.memo));
    await verifyInvoice(invoice2.id, 'b'.repeat(64));
    await waitForWebhookDeliveries();
    expect(outbound).toHaveLength(0);
    const disabledTargetRows = memoryStorage
      .listWebhookDeliveries(SELLER, { invoiceId: invoice2.id })
      .filter((row) => row.destinationId === destination.id);
    expect(disabledTargetRows).toHaveLength(0);

    // Explicit re-enable clears the marker and failure counter.
    const reenabled = await call('PATCH', `/api/webhooks/destinations/${destination.id}`, {
      enabled: true,
    });
    expect(reenabled.status).toBe(200);
    expect(reenabled.body.data.enabled).toBe(true);
    expect(reenabled.body.data.autoDisabledAt).toBeUndefined();
    expect(reenabled.body.data.consecutiveFailures).toBe(0);

    outboundHandler = () => ({ ok: true, statusCode: 200 });
    const testAfterReenable = await call(
      'POST',
      `/api/webhooks/destinations/${destination.id}/test`,
    );
    expect(testAfterReenable.status).toBe(200);
    expect(testAfterReenable.body.data.delivered).toBe(true);
    expect(outbound).toHaveLength(1);
  });

  it('preserves the global operator webhook alongside per-seller destinations', async () => {
    process.env.WEBHOOK_URL = 'https://93.184.216.34/global';
    process.env.WEBHOOK_SECRET = 'global-operator-secret-with-sufficient-length';
    resetConfigForTests();

    const created = await createDestination({ eventTypes: ['invoice.paid'] });
    expect(created.status).toBe(201);

    const invoice = seedInvoice();
    await waitForWebhookDeliveries();
    outbound = [];
    getTransaction.mockResolvedValue(horizonTx(invoice.memo));
    await verifyInvoice(invoice.id);
    await waitForWebhookDeliveries();

    const paidCalls = outbound.filter((req) => JSON.parse(req.body).type === 'invoice.paid');
    expect(paidCalls).toHaveLength(2);
    expect(paidCalls.map((req) => req.url).sort()).toEqual([
      'https://93.184.216.34/global',
      'https://93.184.216.34/hook',
    ]);

    const globalCall = paidCalls.find((req) => req.url.endsWith('/global'))!;
    const destinationCall = paidCalls.find((req) => req.url.endsWith('/hook'))!;
    // The operator webhook keeps the legacy flat fields; seller destinations
    // receive the versioned envelope only.
    expect(JSON.parse(globalCall.body)).toMatchObject({
      invoiceId: invoice.id,
      amount: '5.0000000',
      amountStroops: '50000000',
      asset: 'XLM',
      memo: invoice.memo,
      payer: PAYER,
      txHash: 'd'.repeat(64),
    });
    expect(JSON.parse(destinationCall.body).invoiceId).toBeUndefined();
    expect(
      verifyWebhookSignature(
        globalCall.headers['x-quittance-signature-v1'],
        globalCall.body,
        globalCall.headers['x-quittance-timestamp'],
        'global-operator-secret-with-sufficient-length',
      ),
    ).toBe(true);

    const deliveries = await call(
      'GET',
      '/api/webhooks/deliveries?status=delivered',
    );
    const paidRows = deliveries.body.data.filter((row: any) => row.type === 'invoice.paid');
    expect(paidRows).toHaveLength(2);
    expect(paidRows.some((row: any) => row.destinationId === null)).toBe(true);
    expect(paidRows.some((row: any) => row.destinationId === created.body.data.id)).toBe(true);
  });
});
