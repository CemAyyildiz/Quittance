/**
 * invoice-events.test.ts
 *
 * Server-sent invoice events (issue #1259), consumed with a raw HTTP client so
 * the assertions are about the bytes on the wire: content type, `retry`,
 * `id`/`event`/`data` framing, Last-Event-ID resume, heartbeats, connection
 * limits and the seller stream's authorisation. Horizon is mocked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http, { type IncomingMessage } from 'http';
import type { Server } from 'http';
import { sellerHeaders, sellerToken } from './seller-session-fixture';

process.env.SSE_HEARTBEAT_MS = '60';
process.env.SSE_MAX_CONNECTIONS_PER_CLIENT = '3';
process.env.SSE_RETRY_MS = '1234';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const OTHER_SELLER = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const TX_HASH = 'b'.repeat(64);

const getTransaction = vi.fn();

vi.mock('../src/services/stellar.service', () => ({
  default: {
    getTransaction: (hash: string) => getTransaction(hash),
  },
}));

const { default: app, invoiceEventHub } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');
const { default: invoiceEvents } = await import('../src/events/invoice-event-bus');

let server: Server;
let port: number;
let memoCounter = 0;

interface Frame {
  id?: string;
  event?: string;
  data?: any;
  retry?: number;
}

interface Stream {
  status: number;
  headers: IncomingMessage['headers'];
  frames: Frame[];
  /** Raw body when the response was not an event stream. */
  body: () => string;
  next(predicate: (frame: Frame) => boolean, timeoutMs?: number): Promise<Frame>;
  close(): void;
}

/** Minimal text/event-stream client over node:http. */
function openStream(path: string, headers: Record<string, string> = {}): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      const frames: Frame[] = [];
      const waiters: Array<{ predicate: (f: Frame) => boolean; resolve: (f: Frame) => void }> = [];
      let raw = '';
      let buffer = '';
      let seen = 0;

      const dispatch = (frame: Frame) => {
        frames.push(frame);
        for (const waiter of [...waiters]) {
          if (waiter.predicate(frame)) {
            waiters.splice(waiters.indexOf(waiter), 1);
            waiter.resolve(frame);
          }
        }
      };

      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        raw += chunk;
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const frame: Frame = {};
          for (const line of block.split('\n')) {
            if (!line || line.startsWith(':')) continue;
            const colon = line.indexOf(':');
            const field = line.slice(0, colon);
            const value = line.slice(colon + 1).replace(/^ /, '');
            if (field === 'id') frame.id = value;
            else if (field === 'event') frame.event = value;
            else if (field === 'retry') frame.retry = Number(value);
            else if (field === 'data') frame.data = JSON.parse(value);
          }
          dispatch(frame);
        }
      });
      res.on('error', () => undefined);

      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        frames,
        body: () => raw,
        next(predicate, timeoutMs = 2000) {
          // Frames already received but not yet consumed count too.
          const existing = frames.slice(seen).find(predicate);
          if (existing) {
            seen = frames.indexOf(existing) + 1;
            return Promise.resolve(existing);
          }
          return new Promise((done, fail) => {
            const timer = setTimeout(() => fail(new Error('Timed out waiting for SSE frame')), timeoutMs);
            waiters.push({
              predicate,
              resolve: (frame) => {
                clearTimeout(timer);
                seen = frames.indexOf(frame) + 1;
                done(frame);
              },
            });
          });
        },
        close() {
          req.destroy();
        },
      });
    });
    req.on('error', reject);
  });
}

/** The seller stream URL; EventSource sends the session as access_token. */
function sellerStreamPath(seller: string): string {
  return `/api/events?access_token=${encodeURIComponent(sellerToken(seller))}`;
}

async function readJson(stream: Stream): Promise<any> {
  await new Promise((r) => setTimeout(r, 20));
  return JSON.parse(stream.body());
}

/** `seller` sends that seller's session (for the seller routes). */
async function call(method: 'GET' | 'POST', path: string, body?: unknown, seller?: string) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: sellerHeaders(seller, body !== undefined),
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: (await response.json()) as any };
}

function seedInvoice(overrides: Record<string, unknown> = {}) {
  memoCounter += 1;
  return memoryStorage.createInvoice({
    sellerPublicKey: SELLER,
    amount: 1.5,
    assetCode: 'XLM',
    memo: `EVENTS-${memoCounter}`,
    customerEmail: 'customer@example.com',
    customerName: 'Customer',
    expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    ...overrides,
  });
}

function matchingHorizonTx(memo: string) {
  return {
    transaction: {
      successful: true,
      memo,
      memo_type: 'text',
      ledger_sequence: 4242,
      created_at: new Date().toISOString(),
      preconditions: { timebounds: { max_time: String(Math.floor(Date.now() / 1000) + 3600) } },
    },
    operations: [
      { type: 'payment', to: SELLER, from: PAYER, amount: '1.5000000', asset_type: 'native' },
    ],
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 2000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const open: Stream[] = [];
async function stream(path: string, headers?: Record<string, string>) {
  const s = await openStream(path, headers);
  open.push(s);
  return s;
}

beforeEach(async () => {
  memoryStorage.clear();
  invoiceEvents.reset();
  invoiceEventHub.reopen();
  memoCounter = 0;
  getTransaction.mockReset();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const address = server.address();
  port = typeof address === 'object' && address ? address.port : 0;
});

afterEach(async () => {
  for (const s of open.splice(0)) s.close();
  invoiceEventHub.closeAll();
  await waitFor(() => invoiceEventHub.size === 0);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('GET /api/invoices/:id/events', () => {
  it('answers 404 as JSON, not as an event stream, for an unknown invoice', async () => {
    const s = await stream('/api/invoices/does-not-exist/events');
    expect(s.status).toBe(404);
    expect(s.headers['content-type']).toMatch(/application\/json/);
    expect((await readJson(s)).code).toBe('INVOICE_NOT_FOUND');
  });

  it('opens an event stream with a retry hint and a public snapshot', async () => {
    const invoice = seedInvoice();
    const s = await stream(`/api/invoices/${invoice.id}/events`);

    expect(s.status).toBe(200);
    expect(s.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(s.headers['cache-control']).toMatch(/no-cache/);
    expect(s.headers['x-accel-buffering']).toBe('no');

    const retry = await s.next((f) => f.retry !== undefined);
    expect(retry.retry).toBe(1234);

    const snapshot = await s.next((f) => f.event === 'snapshot');
    expect(snapshot.id).toMatch(/^[0-9a-z]+-\d+$/);
    expect(snapshot.data.invoice.id).toBe(invoice.id);
    expect(snapshot.data.invoice.status).toBe('PENDING');
    // Public stream: the same fields GET /api/invoices/:id gives a payer,
    // so no private contact data.
    expect(snapshot.data.invoice.customerEmail).toBeUndefined();
  });

  it('pushes the paid invoice when verify settles it', async () => {
    const invoice = seedInvoice();
    const s = await stream(`/api/invoices/${invoice.id}/events`);
    const snapshot = await s.next((f) => f.event === 'snapshot');

    getTransaction.mockResolvedValue(matchingHorizonTx(invoice.memo));
    const verify = await call('POST', `/api/invoices/${invoice.id}/verify`, { txHash: TX_HASH });
    expect(verify.status).toBe(200);

    const paid = await s.next((f) => f.event === 'invoice' && f.data.type === 'paid');
    expect(paid.data.invoiceId).toBe(invoice.id);
    expect(paid.data.invoice.status).toBe('PAID');
    expect(paid.data.invoice.paymentTxHash).toBe(TX_HASH);
    expect(paid.data.invoice.customerEmail).toBeUndefined();

    const seq = (id: string) => Number(id.split('-')[1]);
    expect(seq(paid.id!)).toBeGreaterThan(seq(snapshot.id!));
  });

  it('only carries events for its own invoice, with increasing ids', async () => {
    const watched = seedInvoice();
    const other = seedInvoice();
    const s = await stream(`/api/invoices/${watched.id}/events`);
    await s.next((f) => f.event === 'snapshot');

    await call('POST', `/api/invoices/${other.id}/cancel`, {}, SELLER);
    await call('POST', `/api/invoices/${watched.id}/uncollectible`, {}, SELLER);
    await call('POST', `/api/invoices/${watched.id}/extend-expiry`, {
      expiresAt: new Date(Date.now() + 8 * 24 * 3600 * 1000).toISOString(),
    }, SELLER);

    const first = await s.next((f) => f.event === 'invoice');
    expect(first.data.type).toBe('uncollectible');
    expect(s.frames.some((f) => f.data?.invoiceId === other.id)).toBe(false);
  });

  it('replays missed events after Last-Event-ID without a new snapshot', async () => {
    const invoice = seedInvoice();
    const first = await stream(`/api/invoices/${invoice.id}/events`);
    const snapshot = await first.next((f) => f.event === 'snapshot');
    first.close();

    await call('POST', `/api/invoices/${invoice.id}/cancel`, {}, SELLER);

    const resumed = await stream(`/api/invoices/${invoice.id}/events`, {
      'Last-Event-ID': snapshot.id!,
    });
    const voided = await resumed.next((f) => f.event === 'invoice');
    expect(voided.data.type).toBe('voided');
    expect(voided.data.invoice.status).toBe('CANCELLED');
    expect(resumed.frames.some((f) => f.event === 'snapshot')).toBe(false);
    expect(resumed.frames.some((f) => f.event === 'reset')).toBe(false);
  });

  it('accepts lastEventId as a query parameter too', async () => {
    const invoice = seedInvoice();
    const first = await stream(`/api/invoices/${invoice.id}/events`);
    const snapshot = await first.next((f) => f.event === 'snapshot');
    first.close();
    await call('POST', `/api/invoices/${invoice.id}/cancel`, {}, SELLER);

    const resumed = await stream(
      `/api/invoices/${invoice.id}/events?lastEventId=${encodeURIComponent(snapshot.id!)}`,
    );
    expect((await resumed.next((f) => f.event === 'invoice')).data.type).toBe('voided');
  });

  it('signals a reset and sends a snapshot for an id from another epoch', async () => {
    const invoice = seedInvoice();
    const s = await stream(`/api/invoices/${invoice.id}/events`, { 'Last-Event-ID': 'zzzz-5' });
    const reset = await s.next((f) => f.event === 'reset');
    expect(reset.data.reason).toBe('unknown-epoch');
    const snapshot = await s.next((f) => f.event === 'snapshot');
    expect(snapshot.data.invoice.id).toBe(invoice.id);
  });

  it('signals a reset when the id is older than the replay buffer', async () => {
    const invoice = seedInvoice();
    const startId = invoiceEvents.formatId(invoiceEvents.headSeq);
    // Overflow the per-invoice buffer (50) with real events for this invoice.
    for (let i = 0; i < 60; i += 1) {
      invoiceEvents.publish('extended', invoice);
    }
    const s = await stream(`/api/invoices/${invoice.id}/events`, { 'Last-Event-ID': startId });
    expect((await s.next((f) => f.event === 'reset')).data.reason).toBe('buffer-exceeded');
    await s.next((f) => f.event === 'snapshot');
  });

  it('sends heartbeats that carry no event id', async () => {
    const invoice = seedInvoice();
    const s = await stream(`/api/invoices/${invoice.id}/events`);
    const heartbeat = await s.next((f) => f.event === 'heartbeat');
    expect(heartbeat.id).toBeUndefined();
    expect(typeof heartbeat.data.serverTime).toBe('string');
  });

  it('pushes EXPIRED at the deadline of a pending invoice being watched', async () => {
    const invoice = seedInvoice({ expiresAt: new Date(Date.now() + 150) });
    const s = await stream(`/api/invoices/${invoice.id}/events`);
    await s.next((f) => f.event === 'snapshot');
    const expired = await s.next((f) => f.event === 'invoice' && f.data.type === 'expired');
    expect(expired.data.invoice.status).toBe('EXPIRED');
  });

  it('caps open streams per client and frees the slot on disconnect', async () => {
    const invoice = seedInvoice();
    const streams = [];
    for (let i = 0; i < 3; i += 1) {
      const s = await stream(`/api/invoices/${invoice.id}/events`);
      await s.next((f) => f.event === 'snapshot');
      streams.push(s);
    }
    const refused = await stream(`/api/invoices/${invoice.id}/events`);
    expect(refused.status).toBe(429);
    expect(refused.headers['content-type']).toMatch(/application\/json/);
    expect((await readJson(refused)).code).toBe('TOO_MANY_CLIENT_STREAMS');

    streams[0].close();
    await waitFor(() => invoiceEventHub.size === 2);
    const admitted = await stream(`/api/invoices/${invoice.id}/events`);
    expect(admitted.status).toBe(200);
  });

  it('ends every stream on shutdown and refuses new ones', async () => {
    const invoice = seedInvoice();
    const s = await stream(`/api/invoices/${invoice.id}/events`);
    await s.next((f) => f.event === 'snapshot');
    invoiceEventHub.closeAll();
    await waitFor(() => invoiceEventHub.size === 0);
    const refused = await stream(`/api/invoices/${invoice.id}/events`);
    expect(refused.status).toBe(503);
  });
});

describe('GET /api/events (seller stream)', () => {
  it('requires a seller session', async () => {
    const missing = await stream('/api/events');
    expect(missing.status).toBe(401);
    expect(missing.headers['content-type']).toMatch(/application\/json/);
    expect((await readJson(missing)).code).toBe('SESSION_REQUIRED');

    // A public key alone is not a session.
    const keyOnly = await stream(`/api/events?sellerPublicKey=${SELLER}`);
    expect(keyOnly.status).toBe(401);

    const invalid = await stream('/api/events?access_token=not.a.token');
    expect(invalid.status).toBe(401);
  });

  it('accepts the session as a Bearer header too', async () => {
    const s = await stream('/api/events', { Authorization: `Bearer ${sellerToken(SELLER)}` });
    const snapshot = await s.next((f) => f.event === 'snapshot');
    expect(snapshot.data.sellerPublicKey).toBe(SELLER);
  });

  it('sends stats in the snapshot and only that seller\'s events, with contacts', async () => {
    seedInvoice();
    const s = await stream(sellerStreamPath(SELLER));
    const snapshot = await s.next((f) => f.event === 'snapshot');
    expect(snapshot.data.sellerPublicKey).toBe(SELLER);
    expect(snapshot.data.stats.total_invoices).toBe(1);

    seedInvoice({ sellerPublicKey: OTHER_SELLER });
    const mine = seedInvoice();

    const created = await s.next((f) => f.event === 'invoice' && f.data.type === 'created');
    expect(created.data.invoiceId).toBe(mine.id);
    expect(created.data.invoice.customerEmail).toBe('customer@example.com');
    expect(
      s.frames.some((f) => f.data?.invoice?.sellerPublicKey === OTHER_SELLER),
    ).toBe(false);
  });

  it('replays the seller\'s missed events after Last-Event-ID', async () => {
    const invoice = seedInvoice();
    const first = await stream(sellerStreamPath(SELLER));
    const snapshot = await first.next((f) => f.event === 'snapshot');
    first.close();

    getTransaction.mockResolvedValue(matchingHorizonTx(invoice.memo));
    await call('POST', `/api/invoices/${invoice.id}/verify`, { txHash: TX_HASH });

    const resumed = await stream(sellerStreamPath(SELLER), {
      'Last-Event-ID': snapshot.id!,
    });
    const paid = await resumed.next((f) => f.event === 'invoice');
    expect(paid.data.type).toBe('paid');
    expect(resumed.frames.some((f) => f.event === 'snapshot')).toBe(false);
  });
});

describe('read routes', () => {
  it('expire only the past-due invoice that is read, and publish it', async () => {
    const stale = seedInvoice({ expiresAt: new Date(Date.now() - 1000) });
    const fresh = seedInvoice();
    const s = await stream(sellerStreamPath(SELLER));
    await s.next((f) => f.event === 'snapshot');

    const { body } = await call('GET', `/api/invoices/${stale.id}`);
    expect(body.data.status).toBe('EXPIRED');

    const expired = await s.next((f) => f.event === 'invoice' && f.data.type === 'expired');
    expect(expired.data.invoiceId).toBe(stale.id);
    expect(memoryStorage.getInvoiceById(fresh.id)!.status).toBe('PENDING');
  });
});
