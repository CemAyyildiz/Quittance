import { sellerHeaders } from './seller-session-fixture';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'http';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const OTHER_SELLER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');

let server: Server;
let baseUrl: string;
let memoCounter = 0;

function seedInvoice({
  sellerPublicKey = SELLER,
  assetCode = 'XLM',
  status = 'PENDING',
  createdAt,
}: {
  sellerPublicKey?: string;
  assetCode?: string;
  status?: 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED';
  createdAt: string;
}) {
  memoCounter += 1;
  const invoice = memoryStorage.createInvoice({
    sellerPublicKey,
    amount: 10,
    assetCode,
    memo: `FILTER-${memoCounter}`,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });
  return memoryStorage.updateInvoice(invoice.id, {
    status,
    createdAt: new Date(createdAt),
  })!;
}

async function get(path: string) {
  const response = await fetch(`${baseUrl}${path}`, { headers: sellerHeaders(SELLER) });
  return { status: response.status, body: (await response.json()) as any };
}

beforeEach(async () => {
  memoryStorage.clear();
  memoCounter = 0;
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

describe('MVP invoice filters', () => {
  it('uses inclusive UTC day bounds with either bound omitted', async () => {
    const previous = seedInvoice({ createdAt: '2026-02-09T23:59:59.999Z' });
    const first = seedInvoice({ createdAt: '2026-02-10T00:00:00.000Z' });
    const last = seedInvoice({ createdAt: '2026-02-28T23:59:59.999Z' });
    const next = seedInvoice({ createdAt: '2026-03-01T00:00:00.000Z' });
    const originalTimezone = process.env.TZ;

    try {
      process.env.TZ = 'America/Los_Angeles';
      for (const [bounds, expected] of [
        [{ createdFrom: '2026-02-10' }, [first.id, last.id, next.id]],
        [{ createdTo: '2026-02-28' }, [previous.id, first.id, last.id]],
        [
          { createdFrom: '2026-02-10', createdTo: '2026-02-28' },
          [first.id, last.id],
        ],
      ] as const) {
        const query = new URLSearchParams({ sellerPublicKey: SELLER, ...bounds });
        const { status, body } = await get(`/api/invoices?${query}`);
        expect(status).toBe(200);
        expect(body.data.map((invoice: { id: string }) => invoice.id).sort()).toEqual(
          [...expected].sort()
        );
      }
    } finally {
      if (originalTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = originalTimezone;
    }
  });

  it('rejects a timestamp without a timezone', async () => {
    const query = new URLSearchParams({
      sellerPublicKey: SELLER,
      createdTo: '2026-02-28T12:00:00',
    });
    const { status, body } = await get(`/api/invoices?${query}`);

    expect(status).toBe(400);
    expect(body.error).toContain('valid date');
  });

  it('keeps an explicitly zoned timestamp bound exact', async () => {
    const included = seedInvoice({ createdAt: '2026-02-28T11:00:00.000Z' });
    seedInvoice({ createdAt: '2026-02-28T11:00:00.001Z' });
    const query = new URLSearchParams({
      sellerPublicKey: SELLER,
      createdTo: '2026-02-28T12:00:00+01:00',
    });
    const { status, body } = await get(`/api/invoices?${query}`);

    expect(status).toBe(200);
    expect(body.data.map((invoice: { id: string }) => invoice.id)).toEqual([
      included.id,
    ]);
  });

  it('applies status, asset, and inclusive date filters without widening seller scope', async () => {
    const expected = seedInvoice({
      assetCode: 'USDC',
      status: 'PAID',
      createdAt: '2026-02-10T12:00:00.000Z',
    });
    const endOfRange = seedInvoice({
      assetCode: 'USDC',
      status: 'PAID',
      createdAt: '2026-02-28T23:59:59.999Z',
    });
    seedInvoice({
      assetCode: 'USDC',
      status: 'PAID',
      createdAt: '2026-03-01T00:00:00.000Z',
    });
    seedInvoice({
      assetCode: 'XLM',
      status: 'PAID',
      createdAt: '2026-02-15T12:00:00.000Z',
    });
    seedInvoice({
      sellerPublicKey: OTHER_SELLER,
      assetCode: 'USDC',
      status: 'PAID',
      createdAt: '2026-02-15T12:00:00.000Z',
    });

    const query = new URLSearchParams({
      sellerPublicKey: SELLER,
      status: 'PAID',
      assetCode: 'USDC',
      createdFrom: '2026-02-10',
      createdTo: '2026-02-28',
    });
    const { status, body } = await get(`/api/invoices?${query}`);

    expect(status).toBe(200);
    expect(
      body.data.map((invoice: { id: string }) => invoice.id).sort()
    ).toEqual([expected.id, endOfRange.id].sort());
  });

  it('rejects unknown statuses', async () => {
    const query = new URLSearchParams({
      sellerPublicKey: SELLER,
      status: 'UNKNOWN',
    });
    const { status, body } = await get(`/api/invoices?${query}`);

    expect(status).toBe(400);
    expect(body.error).toContain('status must be');
  });

  it('rejects an inverted date range', async () => {
    const query = new URLSearchParams({
      sellerPublicKey: SELLER,
      createdFrom: '2026-03-01',
      createdTo: '2026-02-28',
    });
    const { status, body } = await get(`/api/invoices?${query}`);

    expect(status).toBe(400);
    expect(body.error).toContain('createdFrom');
  });

  it('rejects an invalid date filter', async () => {
    const query = new URLSearchParams({
      sellerPublicKey: SELLER,
      createdFrom: '2026-02-31',
    });
    const { status, body } = await get(`/api/invoices?${query}`);

    expect(status).toBe(400);
    expect(body.error).toContain('valid date');
  });

  it('keeps statistics scoped to the requested seller', async () => {
    seedInvoice({ createdAt: '2026-02-10T12:00:00.000Z' });
    seedInvoice({
      sellerPublicKey: OTHER_SELLER,
      createdAt: '2026-02-10T12:00:00.000Z',
    });

    const { status, body } = await get(
      `/api/invoices/stats?sellerPublicKey=${SELLER}`
    );

    expect(status).toBe(200);
    expect(body.data[0].total_invoices).toBe(1);
  });
});
