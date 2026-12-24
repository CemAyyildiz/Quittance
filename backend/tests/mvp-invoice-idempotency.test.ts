import { sellerHeaders } from './seller-session-fixture';
/**
 * mvp-invoice-idempotency.test.ts
 *
 * Idempotency-Key support on invoice create for the MVP backend (issue #1021).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Server } from 'http';

process.env.SELLER_RATE_LIMIT_ENABLED = 'false';

const SELLER_A = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const SELLER_B = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const USDC_ISSUER_A = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC_ISSUER_B = 'GCKFBEIYV2U22IO2BJ4KVJOIP7XPWQGQFKKWXR6DOSJBV7STMAQSMTGG';

const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');
const {
  clearIdempotencyStore,
  createOnce,
  buildIdempotencyFingerprint,
  IdempotencyConflictError,
} = await import('../src/utils/idempotency');

let server: Server;
let baseUrl: string;

async function create(
  body: unknown,
  idempotencyKey?: string,
): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (idempotencyKey !== undefined) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  const response = await fetch(`${baseUrl}/api/invoices`, {
    method: 'POST',
    headers: { ...headers, ...sellerHeaders((body as { sellerPublicKey?: string }).sellerPublicKey ?? SELLER_A) },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as any,
    headers: response.headers,
  };
}

function createBody(sellerPublicKey: string, extra: Record<string, unknown> = {}) {
  return { amount: 1.5, assetCode: 'XLM', sellerPublicKey, ...extra };
}

beforeEach(async () => {
  memoryStorage.clear();
  clearIdempotencyStore();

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

describe('MVP invoice create Idempotency-Key', () => {
  it('returns the original invoice for the same seller and key and stores one invoice', async () => {
    const first = await create(createBody(SELLER_A), 'submit-1');
    const second = await create(createBody(SELLER_A), 'submit-1');

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.data.invoice.id).toBe(first.body.data.invoice.id);
    expect(second.body.data.invoice.memo).toBe(first.body.data.invoice.memo);
    expect(second.body.data.paymentUrl).toBe(first.body.data.paymentUrl);
    expect(first.headers.get('Idempotent-Replayed')).toBeNull();
    expect(second.headers.get('Idempotent-Replayed')).toBe('true');
    expect(memoryStorage.getAllInvoices().length).toBe(1);
  });

  it('creates one invoice when the same key is submitted concurrently', async () => {
    const results = await Promise.all([
      create(createBody(SELLER_A), 'double-click'),
      create(createBody(SELLER_A), 'double-click'),
      create(createBody(SELLER_A), 'double-click'),
    ]);

    for (const result of results) {
      expect(result.status).toBe(201);
    }
    const ids = new Set(results.map((r) => r.body.data.invoice.id));
    expect(ids.size).toBe(1);
    expect(memoryStorage.getAllInvoices().length).toBe(1);
  });

  it('creates a new invoice for a different key', async () => {
    const first = await create(createBody(SELLER_A), 'key-a');
    const second = await create(createBody(SELLER_A), 'key-b');

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.data.invoice.id).not.toBe(first.body.data.invoice.id);
    expect(second.body.data.invoice.memo).not.toBe(first.body.data.invoice.memo);
    expect(memoryStorage.getAllInvoices().length).toBe(2);
  });

  it('creates a new invoice on every request without a key', async () => {
    const first = await create(createBody(SELLER_A));
    const second = await create(createBody(SELLER_A));

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.data.invoice.id).not.toBe(first.body.data.invoice.id);
    expect(memoryStorage.getAllInvoices().length).toBe(2);
  });

  it("does not return another seller's invoice for the same key", async () => {
    const sellerA = await create(createBody(SELLER_A), 'shared-key');
    const sellerB = await create(createBody(SELLER_B), 'shared-key');
    const sellerARetry = await create(createBody(SELLER_A), 'shared-key');
    const sellerBRetry = await create(createBody(SELLER_B), 'shared-key');

    expect(sellerA.status).toBe(201);
    expect(sellerB.status).toBe(201);
    expect(sellerB.body.data.invoice.id).not.toBe(sellerA.body.data.invoice.id);
    expect(sellerB.body.data.invoice.sellerPublicKey).toBe(SELLER_B);
    expect(sellerB.headers.get('Idempotent-Replayed')).toBeNull();
    expect(sellerARetry.body.data.invoice.id).toBe(sellerA.body.data.invoice.id);
    expect(sellerBRetry.body.data.invoice.id).toBe(sellerB.body.data.invoice.id);
    expect(sellerARetry.headers.get('Idempotent-Replayed')).toBe('true');
    expect(sellerBRetry.headers.get('Idempotent-Replayed')).toBe('true');
    expect(memoryStorage.getAllInvoices().length).toBe(2);
  });

  it('compares keys as exact strings for the same seller', async () => {
    const lower = await create(createBody(SELLER_A), 'shared-key');
    const upper = await create(createBody(SELLER_A), 'Shared-Key');

    expect(lower.status).toBe(201);
    expect(upper.status).toBe(201);
    expect(upper.body.data.invoice.id).not.toBe(lower.body.data.invoice.id);
    expect(upper.headers.get('Idempotent-Replayed')).toBeNull();
    expect(memoryStorage.getAllInvoices().length).toBe(2);
  });

  it('does not replay a stored key when the header is missing', async () => {
    const keyed = await create(createBody(SELLER_A), 'stored-key');
    const unkeyed = await create(createBody(SELLER_A));

    expect(keyed.status).toBe(201);
    expect(unkeyed.status).toBe(201);
    expect(unkeyed.body.data.invoice.id).not.toBe(keyed.body.data.invoice.id);
    expect(unkeyed.headers.get('Idempotent-Replayed')).toBeNull();
    expect(memoryStorage.getAllInvoices().length).toBe(2);
  });

  it('creates once when a key is retried after a 400', async () => {
    const failed = await create(createBody(SELLER_A, { amount: -1 }), 'retry-key');
    expect(failed.status).toBe(400);
    expect(memoryStorage.getAllInvoices().length).toBe(0);

    const retried = await create(createBody(SELLER_A), 'retry-key');
    expect(retried.status).toBe(201);
    expect(retried.headers.get('Idempotent-Replayed')).toBeNull();

    const replay = await create(createBody(SELLER_A), 'retry-key');
    expect(replay.status).toBe(201);
    expect(replay.body.data.invoice.id).toBe(retried.body.data.invoice.id);
    expect(memoryStorage.getAllInvoices().length).toBe(1);
  });

  it('accepts a 128-character key and rejects a longer one with 400', async () => {
    const ok = await create(createBody(SELLER_A), 'k'.repeat(128));
    expect(ok.status).toBe(201);

    const tooLong = await create(createBody(SELLER_A), 'k'.repeat(129));
    expect(tooLong.status).toBe(400);
    expect(tooLong.body).toMatchObject({ success: false });
    expect(tooLong.body.error).toMatch(/128/);
    expect(memoryStorage.getAllInvoices().length).toBe(1);
  });

  it('rejects reusing the same key with a different amount and keeps the original invoice unchanged (issue #1159)', async () => {
    const fixture = {
      key: 'invoice-amount-conflict',
      original: createBody(SELLER_A, { amount: 12.5, assetCode: 'XLM' }),
      mutatedAmount: createBody(SELLER_A, { amount: 25, assetCode: 'XLM' }),
      sameAmountDifferentFormat: createBody(SELLER_A, { amount: '12.50', assetCode: 'xlm' }),
    };

    const first = await create(fixture.original, fixture.key);
    expect(first.status).toBe(201);
    const originalInvoice = first.body.data.invoice;

    const mismatch = await create(fixture.mutatedAmount, fixture.key);
    expect(mismatch.status).toBe(409);
    expect(mismatch.body).toMatchObject({
      success: false,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(mismatch.headers.get('Idempotent-Replayed')).toBeNull();

    // Original invoice in storage is completely unchanged and no second invoice was created.
    const stored = memoryStorage.getAllInvoices();
    expect(stored.length).toBe(1);
    expect(stored[0].id).toBe(originalInvoice.id);
    expect(stored[0].amount).toBe(125_000_000n);
    expect(stored[0].assetCode).toBe('XLM');
    expect(stored[0].memo).toBe(originalInvoice.memo);

    // Retrying with the original amount (even formatted as '12.50') still replays the original invoice.
    const replay = await create(fixture.sameAmountDifferentFormat, fixture.key);
    expect(replay.status).toBe(201);
    expect(replay.headers.get('Idempotent-Replayed')).toBe('true');
    expect(replay.body.data.invoice.id).toBe(originalInvoice.id);
    expect(replay.body.data.invoice.amount).toBe('12.5000000');
    expect(memoryStorage.getAllInvoices().length).toBe(1);
  });

  it('rejects reusing the same key with a different asset code or issuer for the same amount', async () => {
    const fixture = {
      key: 'invoice-asset-conflict',
      xlm: createBody(SELLER_A, { amount: 10, assetCode: 'XLM' }),
      usdcA: createBody(SELLER_A, {
        amount: 10,
        assetCode: 'USDC',
        assetIssuer: USDC_ISSUER_A,
      }),
      usdcB: createBody(SELLER_A, {
        amount: 10,
        assetCode: 'USDC',
        assetIssuer: USDC_ISSUER_B,
      }),
    };

    const first = await create(fixture.xlm, fixture.key);
    expect(first.status).toBe(201);

    const diffAsset = await create(fixture.usdcA, fixture.key);
    expect(diffAsset.status).toBe(409);
    expect(diffAsset.body).toMatchObject({
      success: false,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(memoryStorage.getAllInvoices().length).toBe(1);
    expect(memoryStorage.getAllInvoices()[0].assetCode).toBe('XLM');

    // Also verify differing issuer for the same credit asset code is rejected.
    const issuerKey = 'invoice-issuer-conflict';
    const usdcFirst = await create(fixture.usdcA, issuerKey);
    expect(usdcFirst.status).toBe(201);

    const diffIssuer = await create(fixture.usdcB, issuerKey);
    expect(diffIssuer.status).toBe(409);
    expect(diffIssuer.body).toMatchObject({
      success: false,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(memoryStorage.getAllInvoices().length).toBe(2);
    expect(
      memoryStorage.getInvoiceById(usdcFirst.body.data.invoice.id)?.assetIssuer,
    ).toBe(USDC_ISSUER_A);
  });

  it('still creates a new invoice when a new key is used with a different amount', async () => {
    const first = await create(createBody(SELLER_A, { amount: 10 }), 'key-amount-10');
    const second = await create(createBody(SELLER_A, { amount: 25 }), 'key-amount-25');

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.data.invoice.id).not.toBe(first.body.data.invoice.id);
    expect(second.body.data.invoice.amount).toBe('25.0000000');
    expect(memoryStorage.getAllInvoices().length).toBe(2);
  });

  it('rejects a concurrent in-flight request with the same key and a different amount', async () => {
    let releaseCreate!: (invoice: { id: string; amount: number }) => void;
    const deferred = new Promise<{ id: string; amount: number }>((resolve) => {
      releaseCreate = resolve;
    });
    const stored = new Map<string, { id: string; amount: number }>();

    const firstPromise = createOnce(
      SELLER_A,
      'in-flight-conflict',
      async (id) => stored.get(id),
      async () => {
        const inv = await deferred;
        stored.set(inv.id, inv);
        return inv;
      },
      undefined,
      buildIdempotencyFingerprint({ amount: 10, assetCode: 'XLM' }),
    );

    const secondPromise = createOnce(
      SELLER_A,
      'in-flight-conflict',
      async (id) => stored.get(id),
      async () => ({ id: 'should-not-be-created', amount: 20 }),
      undefined,
      buildIdempotencyFingerprint({ amount: 20, assetCode: 'XLM' }),
    );

    await expect(secondPromise).rejects.toBeInstanceOf(IdempotencyConflictError);

    releaseCreate({ id: 'inv-original', amount: 10 });
    const firstResult = await firstPromise;
    expect(firstResult.replayed).toBe(false);
    expect(firstResult.invoice.id).toBe('inv-original');
    expect(stored.size).toBe(1);
  });

  it('treats a sponsorship opt-in change as different invoice terms', () => {
    expect(
      buildIdempotencyFingerprint({
        amount: 10,
        assetCode: 'XLM',
        feeSponsorshipEnabled: true,
      }),
    ).not.toBe(
      buildIdempotencyFingerprint({
        amount: 10,
        assetCode: 'XLM',
        feeSponsorshipEnabled: false,
      }),
    );
  });
});
