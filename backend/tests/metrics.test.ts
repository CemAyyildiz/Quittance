/**
 * metrics.test.ts (#1278)
 *
 * Drives a scripted sequence of requests through the MVP app (Horizon mocked)
 * and checks the Prometheus output: metric names, counter values after the
 * sequence, and that labels stay bounded (route patterns, no ids/addresses).
 * Also covers GET /metrics auth and the registry primitives.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { sellerAuthorization } from './seller-session-fixture';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const TX_HASH = 'e'.repeat(64);
const TOKEN = 'metrics-test-token-123';

const getTransaction = vi.fn();
vi.mock('../src/services/stellar.service', () => ({
  default: { getTransaction: (hash: string) => getTransaction(hash) },
}));

const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');
const { default: invoiceService } = await import('../src/services/invoice-memory.service');
const { runMvpPaymentMonitorPass } = await import('../src/services/mvp-payment-monitor');
const { metrics, resetMetrics, createRegistry, observeUpstream, registry } = await import('../src/utils/metrics');

function horizonTx(memo: string, successful = true) {
  return {
    transaction: {
      successful,
      memo,
      memo_type: 'text',
      source_account: PAYER,
      ledger_sequence: 12345,
      created_at: new Date().toISOString(),
      preconditions: { timebounds: { max_time: String(Math.floor(Date.now() / 1000) + 3600) } },
    },
    operations: [{ type: 'payment', to: SELLER, from: PAYER, amount: '1.5000000', asset_type: 'native' }],
  };
}

const scrape = () => request(app).get('/metrics').set('Authorization', `Bearer ${TOKEN}`);

beforeEach(() => {
  memoryStorage.clear();
  resetMetrics();
  getTransaction.mockReset();
  process.env.METRICS_TOKEN = TOKEN;
  // Keep request log lines out of the test output.
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  delete process.env.METRICS_TOKEN;
  vi.restoreAllMocks();
});

describe('GET /metrics', () => {
  it('is 404 when METRICS_TOKEN is not configured', async () => {
    delete process.env.METRICS_TOKEN;
    const res = await request(app).get('/metrics');
    expect(res.status).toBe(404);
  });

  it('rejects a missing or wrong bearer token', async () => {
    expect((await request(app).get('/metrics')).status).toBe(401);
    const wrong = await request(app).get('/metrics').set('Authorization', 'Bearer nope');
    expect(wrong.status).toBe(401);
    expect(wrong.headers['www-authenticate']).toBe('Bearer');
  });

  it('serves the Prometheus text format with the right token', async () => {
    const res = await scrape();
    expect(res.status).toBe(200);
    // Express may reorder the parameters; Prometheus only needs both present.
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.headers['content-type']).toContain('version=0.0.4');
    for (const name of [
      'quittance_http_requests_total',
      'quittance_http_request_duration_seconds',
      'quittance_verify_outcomes_total',
      'quittance_settlements_total',
      'quittance_upstream_request_duration_seconds',
      'quittance_monitor_pass_duration_seconds',
      'quittance_webhook_deliveries_total',
      'quittance_email_deliveries_total',
      'quittance_store_operation_duration_seconds',
    ]) {
      expect(res.text).toContain(`# TYPE ${name} `);
    }
  });
});

describe('metrics after a scripted request sequence', () => {
  it('counts requests by route pattern and status class, verify outcomes and settlements', async () => {
    const created = await request(app).post('/api/invoices').set('Authorization', sellerAuthorization(SELLER)).send({ amount: 1.5, sellerPublicKey: SELLER });
    expect(created.status).toBe(201);
    const id = created.body.data.invoice.id as string;
    const memo = created.body.data.invoice.memo as string;

    expect((await request(app).get(`/api/invoices/${id}`)).status).toBe(200);
    expect((await request(app).get('/api/invoices/does-not-exist')).status).toBe(404);
    expect((await request(app).get('/no/such/route/123')).status).toBe(404);
    expect((await request(app).get('/another/unknown')).status).toBe(404);

    // Verify: missing hash, failed tx, then a successful payment that settles.
    expect((await request(app).post(`/api/invoices/${id}/verify`).send({})).body.code).toBe('TX_HASH_REQUIRED');
    getTransaction.mockResolvedValueOnce(horizonTx(memo, false));
    expect((await request(app).post(`/api/invoices/${id}/verify`).send({ txHash: TX_HASH })).body.code).toBe(
      'TX_FAILED',
    );
    getTransaction.mockResolvedValueOnce(horizonTx(memo, true));
    const ok = await request(app).post(`/api/invoices/${id}/verify`).send({ txHash: TX_HASH });
    expect(ok.status).toBe(200);

    const h = metrics.httpRequests;
    expect(h.value({ method: 'POST', route: '/api/invoices', status_class: '2xx' })).toBe(1);
    expect(h.value({ method: 'GET', route: '/api/invoices/:id', status_class: '2xx' })).toBe(1);
    expect(h.value({ method: 'GET', route: '/api/invoices/:id', status_class: '4xx' })).toBe(1);
    expect(h.value({ method: 'GET', route: 'unmatched', status_class: '4xx' })).toBe(2);
    expect(h.value({ method: 'POST', route: '/api/invoices/:id/verify', status_class: '4xx' })).toBe(2);
    expect(h.value({ method: 'POST', route: '/api/invoices/:id/verify', status_class: '2xx' })).toBe(1);
    expect(metrics.httpDuration.count({ method: 'POST', route: '/api/invoices', status_class: '2xx' })).toBe(1);

    const v = metrics.verifyOutcomes;
    expect(v.value({ endpoint: 'verify', code: 'TX_HASH_REQUIRED' })).toBe(1);
    expect(v.value({ endpoint: 'verify', code: 'TX_FAILED' })).toBe(1);
    expect(v.value({ endpoint: 'verify', code: 'OK' })).toBe(1);

    expect(metrics.settlements.value({ source: 'verify' })).toBe(1);
    expect(metrics.storeDuration.count({ operation: 'createInvoice', outcome: 'ok' })).toBeGreaterThanOrEqual(1);

    const text = (await scrape()).text;
    // Bounded labels: no invoice ids, addresses, hashes or raw paths.
    expect(text).not.toContain(id);
    expect(text).not.toContain(SELLER);
    expect(text).not.toContain(TX_HASH);
    expect(text).not.toContain('does-not-exist');
    expect(text).not.toContain('/no/such/route');
    expect(text).toContain(
      'quittance_http_requests_total{method="GET",route="/api/invoices/:id",status_class="2xx"} 1',
    );
  });

  it('attributes monitor settlements and records pass duration and lag', async () => {
    const created = await request(app).post('/api/invoices').set('Authorization', sellerAuthorization(SELLER)).send({ amount: 2, sellerPublicKey: SELLER });
    const invoice = created.body.data.invoice;
    const feed = {
      getRecentPayments: async () => [
        {
          id: 'op-1',
          txHash: 'f'.repeat(64),
          from: PAYER,
          to: SELLER,
          amount: '2.0000000',
          assetCode: 'XLM',
          memo: invoice.memo,
          memoType: 'text',
          ledger: 99,
          createdAt: new Date(Date.now() - 30_000).toISOString(),
        },
      ],
    };

    await runMvpPaymentMonitorPass(invoiceService, feed);

    expect(memoryStorage.getInvoiceById(invoice.id)?.status).toBe('PAID');
    expect(metrics.settlements.value({ source: 'monitor' })).toBe(1);
    expect(metrics.monitorPassDuration.count({ monitor: 'mvp' })).toBe(1);
    expect(metrics.monitorLag.count({ monitor: 'mvp' })).toBe(1);
    expect(metrics.monitorLastPass.value({ monitor: 'mvp' })).toBeGreaterThan(0);
  });

  it('resetMetrics() clears values between tests', async () => {
    await request(app).get('/');
    expect(metrics.httpRequests.value({ method: 'GET', route: '/', status_class: '2xx' })).toBe(1);
    resetMetrics();
    expect(registry.render()).not.toContain('route="/"');
  });
});

describe('upstream timing', () => {
  it('labels ok, not_found and error outcomes and counts only real failures', async () => {
    await observeUpstream('horizon', 'getTransaction', async () => 1);
    const notFound = Object.assign(new Error('nf'), { response: { status: 404 } });
    await expect(observeUpstream('horizon', 'getTransaction', () => Promise.reject(notFound))).rejects.toThrow();
    await expect(observeUpstream('horizon', 'getTransaction', () => Promise.reject(new Error('down')))).rejects.toThrow();

    const d = metrics.upstreamDuration;
    expect(d.count({ upstream: 'horizon', operation: 'getTransaction', outcome: 'ok' })).toBe(1);
    expect(d.count({ upstream: 'horizon', operation: 'getTransaction', outcome: 'not_found' })).toBe(1);
    expect(d.count({ upstream: 'horizon', operation: 'getTransaction', outcome: 'error' })).toBe(1);
    expect(metrics.upstreamFailures.value({ upstream: 'horizon', operation: 'getTransaction' })).toBe(1);
  });
});

describe('registry primitives', () => {
  it('renders cumulative histogram buckets and escapes label values', () => {
    const r = createRegistry();
    const hist = r.histogram('t_seconds', 'help', ['k'], [0.1, 1]);
    hist.observe({ k: 'a"b\nc' }, 0.05);
    hist.observe({ k: 'a"b\nc' }, 0.5);
    hist.observe({ k: 'a"b\nc' }, 5);
    const text = r.render();
    expect(text).toContain('t_seconds_bucket{k="a\\"b\\nc",le="0.1"} 1');
    expect(text).toContain('t_seconds_bucket{k="a\\"b\\nc",le="1"} 2');
    expect(text).toContain('t_seconds_bucket{k="a\\"b\\nc",le="+Inf"} 3');
    expect(text).toContain('t_seconds_count{k="a\\"b\\nc"} 3');
  });

  it('caps series per metric so unbounded labels cannot grow without limit', () => {
    const r = createRegistry();
    const c = r.counter('t_total', 'help', ['id']);
    for (let i = 0; i < 1000; i += 1) c.inc({ id: `inv_${i}` });
    const lines = r.render().split('\n').filter((l) => l.startsWith('t_total{'));
    expect(lines.length).toBeLessThanOrEqual(201);
    expect(c.value({ id: 'overflow' })).toBe(800);
  });

  it('isolates registries created by the factory', () => {
    const a = createRegistry();
    const b = createRegistry();
    a.counter('x_total', 'h').inc();
    expect(b.render()).not.toContain('x_total');
  });
});
