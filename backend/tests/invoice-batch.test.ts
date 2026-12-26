/**
 * invoice-batch.test.ts (#1266)
 *
 * POST /api/invoices/batch (behind the seller session): all-or-nothing
 * creation, per-row errors, memo collisions, idempotent replay
 * (including partial overlap), weighted rate-limit cost, detailed vs
 * generic 413, and the shared batch_create_guard fixture.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Server } from 'http';
import { readFileSync } from 'fs';
import { join } from 'path';
import { sellerHeaders } from './seller-session-fixture';

process.env.SELLER_RATE_LIMIT_MAX = '10';
process.env.SELLER_RATE_LIMIT_WINDOW_MS = '60000';
delete process.env.SELLER_RATE_LIMIT_ENABLED;
delete process.env.INVOICE_BATCH_MAX_COUNT;
delete process.env.INVOICE_BATCH_MAX_TOTAL_STROOPS;
delete process.env.INVOICE_BATCH_MAX_BODY_BYTES;

const SELLER_A = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const SELLER_B = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');
const { clearRateLimitStore } = await import('../src/middleware/rate-limit-stub');
const { clearIdempotencyStore } = await import('../src/utils/idempotency');
const { validateBatchGuard } = await import('../src/utils/batch-create-guard');
const { setConfigForTests } = await import('../src/config/env');

// Batch limits come from the typed config (#1318), cached at load: tests
// set them through setConfigForTests instead of mutating process.env.
const BASE_TEST_CONFIG = {
  SELLER_RATE_LIMIT_MAX: '10',
  SELLER_RATE_LIMIT_WINDOW_MS: '60000',
};

let server: Server;
let baseUrl: string;

async function post(
  path: string,
  body: unknown,
  idempotencyKey?: string,
  // Session account to authenticate as; null sends no session at all.
  authAs: string | null = SELLER_A,
): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(authAs ? sellerHeaders(authAs) : {}),
  };
  if (idempotencyKey !== undefined) headers['Idempotency-Key'] = idempotencyKey;
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any, headers: response.headers };
}

function batch(rows: unknown[], sellerPublicKey: string = SELLER_A) {
  return { sellerPublicKey, invoices: rows };
}

function row(extra: Record<string, unknown> = {}) {
  return { amount: 10, assetCode: 'XLM', customerName: 'Client', ...extra };
}

beforeEach(async () => {
  memoryStorage.clear();
  clearRateLimitStore();
  clearIdempotencyStore();
  setConfigForTests(BASE_TEST_CONFIG);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('shared batch_create_guard fixture', () => {
  it('matches every fixture case (also consumed by the Rust crate)', () => {
    const fixture = JSON.parse(
      readFileSync(join(__dirname, '../../fixtures/batch-create-guard.json'), 'utf8'),
    );
    expect(fixture.cases.length).toBeGreaterThan(0);
    for (const testCase of fixture.cases) {
      const result = validateBatchGuard(
        testCase.amountsStroops.map((amount: string) => BigInt(amount)),
        testCase.maxCount,
        BigInt(testCase.maxTotalStroops),
      );
      expect(result.ok ? 'Ok' : result.code, testCase.name).toBe(testCase.expected);
    }
  });
});

describe('POST /api/invoices/batch', () => {
  it('creates all rows in input order with generated memos and payment links', async () => {
    const res = await post(
      '/api/invoices/batch',
      batch([
        row({ amount: '1,5', customerName: 'First' }),
        row({ amount: 2, customerName: 'Second', memo: 'BATCH-MEMO-1' }),
        // Identical to the first row in every field: allowed, memo differs.
        row({ amount: '1,5', customerName: 'First' }),
      ]),
    );

    expect(res.status).toBe(201);
    expect(res.body.data.count).toBe(3);
    const created = res.body.data.invoices;
    expect(created.map((entry: any) => entry.invoice.customerName)).toEqual([
      'First',
      'Second',
      'First',
    ]);
    expect(created[0].invoice.amount).toBe('1.5000000');
    expect(created[0].invoice.amountStroops).toBe('15000000');
    expect(created[1].invoice.memo).toBe('BATCH-MEMO-1');
    const memos = created.map((entry: any) => entry.invoice.memo);
    expect(new Set(memos).size).toBe(3);
    for (const entry of created) {
      expect(entry.invoice.sellerPublicKey).toBe(SELLER_A);
      expect(entry.paymentUrl).toContain(`/pay/${entry.invoice.id}`);
    }
    expect(memoryStorage.getAllInvoices()).toHaveLength(3);
  });

  it('returns per-row field errors and creates nothing when any row is invalid', async () => {
    const res = await post(
      '/api/invoices/batch',
      batch([
        row(),
        row({ customerEmail: 'not-an-email' }),
        row({ assetCode: 'USDC' }), // credit asset without issuer
        row({ amount: -1 }),
      ]),
    );

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BATCH_VALIDATION_FAILED');
    const byIndex = new Map(res.body.rowErrors.map((entry: any) => [entry.index, entry.fields]));
    expect([...byIndex.keys()]).toEqual([1, 2, 3]);
    expect(byIndex.get(1).customerEmail).toBeDefined();
    expect(byIndex.get(2).assetIssuer).toBeDefined();
    expect(byIndex.get(3).amount).toBeDefined();
    expect(memoryStorage.getAllInvoices()).toHaveLength(0);
  });

  it('rejects memo collisions within the batch and against the store, creating nothing', async () => {
    const single = await post('/api/invoices', {
      amount: 5,
      assetCode: 'XLM',
      sellerPublicKey: SELLER_A,
      memo: 'TAKEN-MEMO',
    });
    expect(single.status).toBe(201);

    const res = await post(
      '/api/invoices/batch',
      batch([
        row({ memo: 'DUP-MEMO' }),
        row({ memo: 'TAKEN-MEMO' }),
        row({ memo: 'DUP-MEMO' }),
        row(),
      ]),
    );

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('MEMO_IN_USE');
    expect(res.body.rowErrors.map((entry: any) => entry.index)).toEqual([1, 2]);
    for (const entry of res.body.rowErrors) {
      expect(entry.fields.memo).toBeDefined();
    }
    // Only the pre-existing single invoice exists.
    expect(memoryStorage.getAllInvoices()).toHaveLength(1);
  });

  it('requires a seller session: unauthenticated batches are rejected', async () => {
    const unauthenticated = await post('/api/invoices/batch', batch([row()]), undefined, null);
    expect(unauthenticated.status).toBe(401);
    expect(memoryStorage.getAllInvoices()).toHaveLength(0);

    // Even an oversize unauthenticated body gets 401, not batch details.
    setConfigForTests({ ...BASE_TEST_CONFIG, INVOICE_BATCH_MAX_BODY_BYTES: '200' });
    const oversizeUnauthenticated = await post(
      '/api/invoices/batch',
      batch([row({ description: 'x'.repeat(300) })]),
      undefined,
      null,
    );
    expect(oversizeUnauthenticated.status).toBe(401);
    expect(memoryStorage.getAllInvoices()).toHaveLength(0);
  });

  it('takes the seller from the session and rejects another account', async () => {
    // No top-level sellerPublicKey: rows inherit the session account.
    const inherited = await post('/api/invoices/batch', { invoices: [row()] });
    expect(inherited.status).toBe(201);
    expect(inherited.body.data.invoices[0].invoice.sellerPublicKey).toBe(SELLER_A);
    memoryStorage.clear();

    // A top-level sellerPublicKey naming another account is a 403, even
    // though the session itself is valid.
    const wrongSeller = await post(
      '/api/invoices/batch',
      batch([row()], SELLER_B),
    );
    expect(wrongSeller.status).toBe(403);
    expect(wrongSeller.body.code).toBe('SELLER_MISMATCH');

    // A row for another account is a per-row error and creates nothing.
    const mismatch = await post(
      '/api/invoices/batch',
      batch([row(), row({ sellerPublicKey: SELLER_B })]),
    );
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.rowErrors).toEqual([
      { index: 1, fields: { sellerPublicKey: [expect.any(String)] } },
    ]);
    expect(memoryStorage.getAllInvoices()).toHaveLength(0);
  });

  it('rejects empty and oversize batches before creating anything', async () => {
    const empty = await post('/api/invoices/batch', batch([]));
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('EmptyBatch');

    const oversize = await post(
      '/api/invoices/batch',
      batch(Array.from({ length: 101 }, () => row())),
    );
    expect(oversize.status).toBe(400);
    expect(oversize.body.code).toBe('CountExceeded');
    expect(memoryStorage.getAllInvoices()).toHaveLength(0);
  });

  it('rejects an oversize body from its size before parsing rows', async () => {
    setConfigForTests({ ...BASE_TEST_CONFIG, INVOICE_BATCH_MAX_BODY_BYTES: '200' });
    const res = await post(
      '/api/invoices/batch',
      batch([row({ description: 'x'.repeat(300) })]),
    );
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('BATCH_TOO_LARGE');
    // Detailed inside the batch route: the configured limits are named.
    expect(res.body.error).toContain('200 bytes');
    expect(res.body.error).toContain('maximum 100 invoices per batch');
    expect(memoryStorage.getAllInvoices()).toHaveLength(0);
  });

  it('keeps the 413 generic outside the batch route', async () => {
    // Over the global JSON parser limit on the single-create route: no
    // batch code, no batch limits, just the generic message.
    const res = await post('/api/invoices', {
      amount: 5,
      assetCode: 'XLM',
      sellerPublicKey: SELLER_A,
      description: 'x'.repeat(200_000),
    });
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
    expect(res.body.error).toBe('Request body too large.');
    expect(memoryStorage.getAllInvoices()).toHaveLength(0);
  });

  it('enforces the configured maximum total from the guard', async () => {
    // 15 XLM in stroops; the batch below totals 20.
    setConfigForTests({ ...BASE_TEST_CONFIG, INVOICE_BATCH_MAX_TOTAL_STROOPS: '150000000' });
    const res = await post('/api/invoices/batch', batch([row(), row()]));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TotalExceeded');
    expect(memoryStorage.getAllInvoices()).toHaveLength(0);
  });

  it('carries escrow payees through a batch row', async () => {
    const payees = [
      { address: SELLER_A, bps: 7000 },
      { address: SELLER_B, bps: 3000 },
    ];
    const res = await post('/api/invoices/batch', batch([row({ payees }), row()]));
    expect(res.status).toBe(201);
    expect(res.body.data.invoices[0].payees).toEqual(payees);
    expect(res.body.data.invoices[1].payees).toBeUndefined();
    // getAllInvoices sorts newest-first and both rows can share a
    // createdAt millisecond, so look the stored invoice up by id rather
    // than assuming index 0 is the first row.
    const stored = memoryStorage
      .getAllInvoices()
      .find((invoice) => invoice.id === res.body.data.invoices[0].invoice.id);
    expect(stored?.payees).toEqual(payees);
  });

  it('accepts a credit asset row with an issuer', async () => {
    const res = await post(
      '/api/invoices/batch',
      batch([row({ assetCode: 'USDC', assetIssuer: USDC_ISSUER })]),
    );
    expect(res.status).toBe(201);
    expect(res.body.data.invoices[0].invoice.assetIssuer).toBe(USDC_ISSUER);
  });
});

describe('batch idempotency', () => {
  it('replays the same batch under the same key and creates once', async () => {
    const payload = batch([row({ customerName: 'A' }), row({ customerName: 'B' })]);
    const first = await post('/api/invoices/batch', payload, 'batch-1');
    const second = await post('/api/invoices/batch', payload, 'batch-1');

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get('Idempotent-Replayed')).toBe('true');
    expect(second.body.data.invoices.map((e: any) => e.invoice.id)).toEqual(
      first.body.data.invoices.map((e: any) => e.invoice.id),
    );
    expect(memoryStorage.getAllInvoices()).toHaveLength(2);
  });

  it('creates once when the same key is submitted concurrently', async () => {
    const payload = batch([row(), row()]);
    const results = await Promise.all([
      post('/api/invoices/batch', payload, 'batch-concurrent'),
      post('/api/invoices/batch', payload, 'batch-concurrent'),
      post('/api/invoices/batch', payload, 'batch-concurrent'),
    ]);
    for (const res of results) expect(res.status).toBe(201);
    const idSets = results.map((res) =>
      res.body.data.invoices.map((e: any) => e.invoice.id).join(','),
    );
    expect(new Set(idSets).size).toBe(1);
    expect(memoryStorage.getAllInvoices()).toHaveLength(2);
  });

  it('rejects a partially overlapping batch under the same key and creates nothing new', async () => {
    const first = await post(
      '/api/invoices/batch',
      batch([row({ customerName: 'A' }), row({ customerName: 'B' })]),
      'batch-overlap',
    );
    expect(first.status).toBe(201);

    // Shares the first row, replaces the second: not a replay.
    const overlap = await post(
      '/api/invoices/batch',
      batch([row({ customerName: 'A' }), row({ customerName: 'C' })]),
      'batch-overlap',
    );
    expect(overlap.status).toBe(409);
    expect(overlap.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(memoryStorage.getAllInvoices()).toHaveLength(2);

    // A subset under the same key is also a conflict, not a partial replay.
    const subset = await post(
      '/api/invoices/batch',
      batch([row({ customerName: 'A' })]),
      'batch-overlap',
    );
    expect(subset.status).toBe(409);
    expect(memoryStorage.getAllInvoices()).toHaveLength(2);
  });

  it('can retry with the same key after a validation failure', async () => {
    const failed = await post(
      '/api/invoices/batch',
      batch([row({ customerEmail: 'nope' })]),
      'batch-retry',
    );
    expect(failed.status).toBe(400);

    const retried = await post('/api/invoices/batch', batch([row()]), 'batch-retry');
    expect(retried.status).toBe(201);
    expect(retried.headers.get('Idempotent-Replayed')).toBeNull();
    expect(memoryStorage.getAllInvoices()).toHaveLength(1);
  });
});

describe('batch rate-limit weighting', () => {
  it('charges one unit per row against the seller-create quota', async () => {
    // Quota is 10 (SELLER_RATE_LIMIT_MAX above).
    const six = await post(
      '/api/invoices/batch',
      batch(Array.from({ length: 6 }, () => row())),
    );
    expect(six.status).toBe(201);
    expect(six.headers.get('X-RateLimit-Remaining')).toBe('4');

    // 5 more do not fit in the remaining 4: rejected, nothing created,
    // and the rejected batch consumes no quota.
    const five = await post(
      '/api/invoices/batch',
      batch(Array.from({ length: 5 }, () => row())),
    );
    expect(five.status).toBe(429);
    expect(memoryStorage.getAllInvoices()).toHaveLength(6);

    const four = await post(
      '/api/invoices/batch',
      batch(Array.from({ length: 4 }, () => row())),
    );
    expect(four.status).toBe(201);
    expect(four.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(memoryStorage.getAllInvoices()).toHaveLength(10);

    // The quota is shared with single create.
    const single = await post('/api/invoices', {
      amount: 1,
      assetCode: 'XLM',
      sellerPublicKey: SELLER_A,
    });
    expect(single.status).toBe(429);
    expect(memoryStorage.getAllInvoices()).toHaveLength(10);
  });
});
