import { sellerHeaders } from './seller-session-fixture';
/**
 * mvp-webhook.test.ts
 *
 * Persistent webhook outbox behavior (issues #1257/#1258) driven over HTTP
 * against a local receiver with Horizon mocked:
 *
 * - one signed POST per transition into paid using scheme v1
 *   (HMAC-SHA256 over `${timestamp}.${rawBody}`),
 * - stable event ID, attempt number and timestamp headers across retries,
 * - versioned payload that excludes customer email,
 * - capped retries with backoff, dead-lettering and replay,
 * - the invoice stays paid when delivery fails,
 * - a second verify on the same invoice sends nothing,
 * - with the env vars unset nothing is delivered,
 * - a missing secret is logged once and disables delivery,
 * - oversized payloads are dead-lettered without a request,
 * - redirects are never followed,
 * - per-invoice ordering and expired-lease resumption in the store,
 * - the secret never reaches a response or a log line.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { createHmac } from 'crypto';
import { setConfigForTests } from '../src/config/env';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const OTHER_SELLER = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const SECRET = 'test-webhook-secret';
const TX_HASH = 'e'.repeat(64);

const getTransaction = vi.fn();

vi.mock('../src/services/stellar.service', () => ({
  default: {
    getTransaction: (hash: string) => getTransaction(hash),
  },
}));

const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');
const { default: invoiceService } = await import('../src/services/invoice-memory.service');
const {
  waitForWebhookDeliveries,
  verifyWebhookSignature,
  computeWebhookSignature,
  decideRetry,
} = await import('../src/services/webhook.service');
const { setWebhookTransportForTests } = await import('../src/services/webhook-transport');
const { default: logger } = await import('../src/utils/log');

const originalEnv = {
  WEBHOOK_URL: process.env.WEBHOOK_URL,
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET,
  WEBHOOK_RETRY_BASE_MS: process.env.WEBHOOK_RETRY_BASE_MS,
  WEBHOOK_MAX_BACKOFF_MS: process.env.WEBHOOK_MAX_BACKOFF_MS,
  WEBHOOK_MAX_ATTEMPTS: process.env.WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_RETRY_HORIZON_MS: process.env.WEBHOOK_RETRY_HORIZON_MS,
  WEBHOOK_MAX_PAYLOAD_BYTES: process.env.WEBHOOK_MAX_PAYLOAD_BYTES,
  WEBHOOK_TIMEOUT_MS: process.env.WEBHOOK_TIMEOUT_MS,
};

interface ReceivedRequest {
  raw: string;
  headers: Record<string, string | string[] | undefined>;
  receivedAt: number;
}

let apiServer: Server;
let baseUrl: string;
let receiver: Server;
let receiverPort: number;
let received: ReceivedRequest[];
let receiverHandler: (req: any, res: any, raw: string) => void;
let memoCounter = 0;
let webhookConfigOverrides: Parameters<typeof setConfigForTests>[0] = {};

function configureWebhook(
  overrides: Parameters<typeof setConfigForTests>[0] = {},
): void {
  webhookConfigOverrides = { ...webhookConfigOverrides, ...overrides };
  setConfigForTests({
    WEBHOOK_URL: `http://127.0.0.1:${receiverPort}/hook`,
    WEBHOOK_SECRET: SECRET,
    WEBHOOK_RETRY_BASE_MS: '40',
    WEBHOOK_MAX_BACKOFF_MS: '80',
    WEBHOOK_MAX_ATTEMPTS: '3',
    WEBHOOK_RETRY_HORIZON_MS: '60000',
    ...webhookConfigOverrides,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function seedInvoice(overrides: Record<string, unknown> = {}) {
  memoCounter += 1;
  return memoryStorage.createInvoice({
    sellerPublicKey: SELLER,
    amount: 1.5,
    assetCode: 'XLM',
    memo: `HOOK-${memoCounter}`,
    customerEmail: 'customer@example.com',
    customerName: 'Private Customer',
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    ...overrides,
  });
}

function matchingHorizonTx(memo: string) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  return {
    transaction: {
      successful: true,
      memo,
      memo_type: 'text',
      source_account: PAYER,
      ledger_sequence: 1,
      created_at: new Date().toISOString(),
      preconditions: { timebounds: { max_time: String(nowSeconds + 3600) } },
    },
    operations: [
      {
        type: 'payment',
        to: SELLER,
        from: PAYER,
        amount: '1.5000000',
        asset_type: 'native',
      },
    ],
  };
}

async function call(method: 'GET' | 'POST', path: string, body?: unknown, session: string | null = SELLER) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: sellerHeaders(session ?? undefined, body !== undefined),
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: (await response.json()) as any };
}

async function verify(invoiceId: string, txHash: string = TX_HASH) {
  return call('POST', `/api/invoices/${invoiceId}/verify`, { txHash });
}

/** Wait for outbox retries scheduled in the near future to become due. */
async function drainUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await waitForWebhookDeliveries();
    if (await predicate()) return;
    await sleep(20);
  }
  await waitForWebhookDeliveries();
}

beforeEach(async () => {
  memoryStorage.clear();
  setWebhookTransportForTests(null);
  memoCounter = 0;
  received = [];
  receiverHandler = (req, res, raw) => {
    received.push({ raw, headers: req.headers, receivedAt: Date.now() });
    res.statusCode = 200;
    res.end('ok');
  };
  getTransaction.mockReset();

  receiver = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      receiverHandler(req, res, raw);
    });
  });

  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
  receiverPort = (receiver.address() as AddressInfo).port;

  webhookConfigOverrides = {};
  configureWebhook();

  await new Promise<void>((resolve) => {
    apiServer = app.listen(0, () => resolve());
  });
  const address = apiServer.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await waitForWebhookDeliveries();

  await new Promise<void>((resolve) => apiServer.close(() => resolve()));
  receiver.closeAllConnections?.();
  await new Promise<void>((resolve) => receiver.close(() => resolve()));

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  setConfigForTests({});
  setWebhookTransportForTests(null);
  vi.restoreAllMocks();
});

describe('paid-invoice webhook outbox', () => {
  it('sends one signed POST with scheme v1 and a versioned payload without customer email', async () => {
    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(matchingHorizonTx(invoice.memo));

    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const response = await verify(invoice.id);
    await waitForWebhookDeliveries();
    const logged = stdout.mock.calls.map((args) => String(args[0])).join('');
    stdout.mockRestore();

    expect(response.status).toBe(200);
    expect(received).toHaveLength(1);

    const { raw, headers } = received[0];
    const payload = JSON.parse(raw);
    expect(payload).toMatchObject({
      type: 'invoice.paid',
      version: 1,
      // Legacy operator fields stay at the top level for existing receivers.
      invoiceId: invoice.id,
      amount: '1.5000000',
      amountStroops: '15000000',
      asset: 'XLM',
      memo: invoice.memo,
      payer: PAYER,
      txHash: TX_HASH,
      data: {
        invoice: {
          id: invoice.id,
          sellerPublicKey: SELLER,
          amount: 1.5,
          assetCode: 'XLM',
          memo: invoice.memo,
          status: 'PAID',
          payerPublicKey: PAYER,
          paymentTxHash: TX_HASH,
        },
      },
    });
    expect(payload.id).toBe(headers['x-quittance-event-id']);
    expect(headers['x-quittance-event']).toBe('invoice.paid');
    expect(headers['x-quittance-attempt']).toBe('1');
    const timestamp = String(headers['x-quittance-timestamp']);
    expect(timestamp).toMatch(/^\d+$/);
    expect(headers['x-quittance-signature-version']).toBe('v1');
    expect(headers['x-quittance-signature']).toBe(
      `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`,
    );
    expect(headers['x-quittance-signature-v1']).toBe(
      `v1=${computeWebhookSignature(raw, SECRET, timestamp)}`,
    );
    expect(
      verifyWebhookSignature(headers['x-quittance-signature'] as string, raw, timestamp, SECRET),
    ).toBe(true);
    expect(
      verifyWebhookSignature(
        headers['x-quittance-signature-v1'] as string,
        raw,
        timestamp,
        SECRET,
      ),
    ).toBe(true);

    // Customer PII is never part of a webhook payload.
    expect(raw).not.toContain('customer@example.com');
    expect(raw).not.toContain('Private Customer');
    expect(raw).not.toMatch(/customerEmail|customerName/i);

    // The secret is never echoed in the response or written to a log line.
    expect(JSON.stringify(response.body)).not.toContain(SECRET);
    expect(logged).not.toContain(SECRET);

    const deliveries = memoryStorage.listWebhookDeliveries(SELLER);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].status).toBe('delivered');
    expect(deliveries[0].attempts).toBe(1);
    expect(memoryStorage.listWebhookAttempts(deliveries[0].id)).toMatchObject([
      { attemptNumber: 1, outcome: 'delivered', statusCode: 200 },
    ]);
  });

  it('retries with backoff and keeps the same event_id across attempts', async () => {
    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(matchingHorizonTx(invoice.memo));

    let failures = 2;
    receiverHandler = (req, res, raw) => {
      received.push({ raw, headers: req.headers, receivedAt: Date.now() });
      const failing = failures > 0;
      if (failing) failures -= 1;
      res.statusCode = failing ? 500 : 200;
      res.end('ok');
    };

    const response = await verify(invoice.id);
    await drainUntil(() => received.length >= 3);

    expect(response.status).toBe(200);
    expect(received).toHaveLength(3);
    const eventIds = new Set(received.map((r) => r.headers['x-quittance-event-id']));
    expect(eventIds.size).toBe(1);
    expect(received.map((r) => r.headers['x-quittance-attempt'])).toEqual(['1', '2', '3']);

    const firstGap = received[1].receivedAt - received[0].receivedAt;
    const secondGap = received[2].receivedAt - received[1].receivedAt;
    expect(firstGap).toBeGreaterThanOrEqual(15);
    expect(secondGap).toBeGreaterThanOrEqual(30);

    const after = await call('GET', `/api/invoices/${invoice.id}`);
    expect(after.body.data.status).toBe('PAID');

    const [delivery] = memoryStorage.listWebhookDeliveries(SELLER);
    expect(delivery.status).toBe('delivered');
    expect(delivery.attempts).toBe(3);
    expect(memoryStorage.listWebhookAttempts(delivery.id).map((a) => a.outcome)).toEqual([
      'failed',
      'failed',
      'delivered',
    ]);
  });

  it('dead-letters after the retry budget and supports replay with the same event_id', async () => {
    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(matchingHorizonTx(invoice.memo));

    let receiverStatus = 500;
    receiverHandler = (req, res, raw) => {
      received.push({ raw, headers: req.headers, receivedAt: Date.now() });
      res.statusCode = receiverStatus;
      res.end('ok');
    };

    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    const response = await verify(invoice.id);
    await drainUntil(
      () => memoryStorage.listWebhookDeliveries(SELLER)[0]?.status === 'dead_letter',
    );

    expect(response.status).toBe(200);
    expect(received).toHaveLength(3);
    expect(error).toHaveBeenCalled();
    expect(JSON.stringify(error.mock.calls)).not.toContain(SECRET);

    const after = await call('GET', `/api/invoices/${invoice.id}`);
    expect(after.body.data.status).toBe('PAID');

    const [dead] = memoryStorage.listWebhookDeliveries(SELLER);
    expect(dead.status).toBe('dead_letter');
    expect(dead.lastError).toBe('http_500');
    expect(dead.deadLetteredAt).toBeInstanceOf(Date);
    expect(memoryStorage.listWebhookAttempts(dead.id)).toHaveLength(3);

    // The authenticated session scopes the list; request-supplied identities
    // cannot select another seller's records.
    const missingSession = await call('GET', '/api/webhooks/deliveries', undefined, null);
    expect(missingSession.status).toBe(401);
    const otherSellerList = await call(
      'GET',
      '/api/webhooks/deliveries?sellerPublicKey=' + SELLER,
      undefined,
      OTHER_SELLER,
    );
    expect(otherSellerList.body.data).toHaveLength(0);

    const listed = await call('GET', '/api/webhooks/deliveries');
    expect(listed.status).toBe(200);
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0].status).toBe('dead_letter');

    // Another seller cannot replay.
    const foreignReplay = await call('POST', `/api/webhooks/deliveries/${dead.id}/replay`, {
      sellerPublicKey: SELLER,
    }, OTHER_SELLER);
    expect(foreignReplay.status).toBe(404);

    receiverStatus = 200;
    const eventIdBefore = dead.eventId;
    const replay = await call('POST', `/api/webhooks/deliveries/${dead.id}/replay`);
    expect(replay.status).toBe(200);
    expect(replay.body.data.status).toBe('pending');
    expect(replay.body.data.attempts).toBe(0);
    expect(replay.body.data.eventId).toBe(eventIdBefore);

    await waitForWebhookDeliveries();
    expect(received).toHaveLength(4);
    expect(received[3].headers['x-quittance-event-id']).toBe(eventIdBefore);
    expect(received[3].headers['x-quittance-attempt']).toBe('1');
    const [delivered] = memoryStorage.listWebhookDeliveries(SELLER);
    expect(delivered.status).toBe('delivered');
    expect(delivered.eventId).toBe(eventIdBefore);
  });

  it('does not send a second webhook when the same invoice is verified twice', async () => {
    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(matchingHorizonTx(invoice.memo));

    const first = await verify(invoice.id);
    const second = await verify(invoice.id);
    await waitForWebhookDeliveries();

    expect(first.status).toBe(200);
    expect(second.status).toBe(400);
    expect(second.body.code).toBe('INVOICE_ALREADY_PAID');
    expect(received).toHaveLength(1);
  });

  it('does not re-update or re-send when markAsPaid is called for a paid invoice', async () => {
    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(matchingHorizonTx(invoice.memo));

    await verify(invoice.id);
    await waitForWebhookDeliveries();

    const repeated = await invoiceService.markAsPaid(invoice.id, 'f'.repeat(64), PAYER);
    await waitForWebhookDeliveries();

    expect(repeated.paymentTxHash).toBe(TX_HASH);
    expect(received).toHaveLength(1);
    expect(memoryStorage.listWebhookDeliveries(SELLER)).toHaveLength(1);
  });

  it('behaves exactly as before when the webhook env vars are unset', async () => {
    setConfigForTests({});

    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(matchingHorizonTx(invoice.memo));

    const response = await verify(invoice.id);
    await waitForWebhookDeliveries();

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data.status).toBe('PAID');
    expect(received).toHaveLength(0);
    expect(memoryStorage.listWebhookDeliveries(SELLER)).toHaveLength(0);
  });

  it('refuses a webhook URL without a strong secret at config load time', () => {
    expect(() => setConfigForTests({ WEBHOOK_URL: 'http://127.0.0.1:1/hook' })).toThrow(/WEBHOOK_SECRET/);
    expect(() =>
      setConfigForTests({ WEBHOOK_URL: 'http://127.0.0.1:1/hook', WEBHOOK_SECRET: 'short' }),
    ).toThrow(/WEBHOOK_SECRET/);
    setConfigForTests({ WEBHOOK_URL: 'http://127.0.0.1:1/hook', WEBHOOK_SECRET: SECRET });
    expect(received).toHaveLength(0);
  });

  it('dead-letters oversized payloads without making a request', async () => {
    configureWebhook({ WEBHOOK_MAX_PAYLOAD_BYTES: '200' });
    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(matchingHorizonTx(invoice.memo));

    const response = await verify(invoice.id);
    await waitForWebhookDeliveries();

    expect(response.status).toBe(200);
    expect(received).toHaveLength(0);
    const [delivery] = memoryStorage.listWebhookDeliveries(SELLER);
    expect(delivery.status).toBe('dead_letter');
    expect(delivery.lastError).toBe('payload_size_exceeded');
    expect(memoryStorage.listWebhookAttempts(delivery.id)).toHaveLength(0);

    const listed = await call('GET', '/api/webhooks/deliveries');
    expect(listed.status).toBe(200);
    expect(listed.body.data[0].status).toBe('dead_letter');
  });

  it('never follows redirects', async () => {
    configureWebhook({ WEBHOOK_MAX_ATTEMPTS: '1' });
    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(matchingHorizonTx(invoice.memo));

    let redirectedHits = 0;
    receiverHandler = (req, res, raw) => {
      if (req.url === '/redirect-target') {
        redirectedHits += 1;
        res.statusCode = 200;
        res.end('ok');
        return;
      }
      received.push({ raw, headers: req.headers, receivedAt: Date.now() });
      res.statusCode = 302;
      res.setHeader('Location', `http://127.0.0.1:${receiverPort}/redirect-target`);
      res.end();
    };

    await verify(invoice.id);
    await waitForWebhookDeliveries();

    expect(received).toHaveLength(1);
    expect(redirectedHits).toBe(0);
    const [delivery] = memoryStorage.listWebhookDeliveries(SELLER);
    expect(delivery.status).toBe('dead_letter');
    expect(delivery.lastError).toBe('redirect_not_followed');
  });

  it('preserves per-invoice ordering and resumes expired leases', async () => {
    const created = new Date(Date.now() - 1000);
    const rows = memoryStorage.enqueueWebhookDeliveries([
      {
        eventId: '11111111-1111-4111-8111-111111111111',
        type: 'invoice.created',
        payload: '{"n":1}',
        sellerPublicKey: SELLER,
        invoiceId: 'inv-order',
        createdAt: new Date(created.getTime()),
      },
      {
        eventId: '22222222-2222-4222-8222-222222222222',
        type: 'invoice.paid',
        payload: '{"n":2}',
        sellerPublicKey: SELLER,
        invoiceId: 'inv-order',
        createdAt: new Date(created.getTime() + 10),
      },
    ]);

    // Only the first row for the invoice is claimable.
    const firstClaim = memoryStorage.claimDueWebhookDeliveries('owner-a', 10, 30_000);
    expect(firstClaim.map((r) => r.id)).toEqual([rows[0].id]);
    expect(firstClaim[0].attempts).toBe(1);

    // While the first is leased, the second stays blocked.
    expect(memoryStorage.claimDueWebhookDeliveries('owner-b', 10, 30_000)).toHaveLength(0);

    // Lease expiry lets another worker resume the same row.
    memoryStorage.completeWebhookDelivery(rows[0].id, 'owner-a', {
      status: 'leased',
      nextAttemptAt: new Date(0),
    });
    // completeWebhookDelivery clears the lease, so simulate an expired lease directly.
    const stored = (memoryStorage as any).webhookOutbox.get(rows[0].id);
    stored.status = 'leased';
    stored.leaseOwner = 'owner-a';
    stored.leaseExpiresAt = new Date(Date.now() - 1000);

    const resumed = memoryStorage.claimDueWebhookDeliveries('owner-b', 10, 30_000);
    expect(resumed.map((r) => r.id)).toEqual([rows[0].id]);
    expect(resumed[0].leaseOwner).toBe('owner-b');

    memoryStorage.completeWebhookDelivery(rows[0].id, 'owner-b', {
      status: 'delivered',
      deliveredAt: new Date(),
    });

    const nextClaim = memoryStorage.claimDueWebhookDeliveries('owner-b', 10, 30_000);
    expect(nextClaim.map((r) => r.id)).toEqual([rows[1].id]);
  });

  it('caps exponential backoff with jitter over a multi-hour horizon', () => {
    configureWebhook({
      WEBHOOK_RETRY_BASE_MS: '1000',
      WEBHOOK_MAX_BACKOFF_MS: '2000',
      WEBHOOK_MAX_ATTEMPTS: '20',
      WEBHOOK_RETRY_HORIZON_MS: '3600000',
    });
    const createdAt = new Date();
    const now = new Date(createdAt.getTime() + 1000);

    const first = decideRetry(1, createdAt, now);
    expect(first.deadLetter).toBe(false);
    expect(first.delayMs).toBeGreaterThanOrEqual(500);
    expect(first.delayMs).toBeLessThanOrEqual(1000);

    // Delay is capped at max backoff, never larger.
    const capped = decideRetry(10, createdAt, now);
    expect(capped.delayMs).toBeLessThanOrEqual(2000);
    expect(capped.delayMs).toBeGreaterThanOrEqual(1000);

    // Once the next attempt would pass the horizon, dead-letter.
    const beforeHorizon = new Date(createdAt.getTime() + 3600000 - 2000);
    expect(decideRetry(1, createdAt, beforeHorizon).delayMs).toBeLessThanOrEqual(1000);
    const pastHorizon = new Date(createdAt.getTime() + 3600000);
    expect(decideRetry(1, createdAt, pastHorizon).deadLetter).toBe(true);

    // Max attempts always dead-letters.
    configureWebhook({ WEBHOOK_MAX_ATTEMPTS: '2' });
    expect(decideRetry(2, createdAt, now).deadLetter).toBe(true);
  });
});
