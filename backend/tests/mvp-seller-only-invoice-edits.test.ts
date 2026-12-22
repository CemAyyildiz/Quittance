import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'http';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const OTHER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');

let server: Server;
let baseUrl: string;

async function call(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: (await response.json()) as any };
}

function seed() {
  return memoryStorage.createInvoice({
    sellerPublicKey: SELLER,
    amount: 10,
    assetCode: 'XLM',
    memo: `EDIT-${Date.now()}-${Math.random()}`,
    description: 'Original description',
  });
}

beforeEach(async () => {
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
});

describe('MVP seller-only invoice edits', () => {
  it('lets the seller edit a pending description', async () => {
    const invoice = seed();
    const result = await call('PATCH', `/api/invoices/${invoice.id}`, {
      sellerPublicKey: SELLER,
      description: 'Updated description',
    });

    expect(result.status).toBe(200);
    expect(result.body.data.description).toBe('Updated description');
    expect(memoryStorage.getInvoiceById(invoice.id)?.description).toBe('Updated description');
  });

  it('rejects description edits, voids, and uncollectible from another wallet', async () => {
    const invoice = seed();

    const edit = await call('PATCH', `/api/invoices/${invoice.id}`, {
      sellerPublicKey: OTHER,
      description: 'Hijacked',
    });
    const voided = await call('POST', `/api/invoices/${invoice.id}/cancel`, {
      sellerPublicKey: OTHER,
    });
    const uncollectible = await call('POST', `/api/invoices/${invoice.id}/uncollectible`, {
      sellerPublicKey: OTHER,
    });

    expect(edit.status).toBe(403);
    expect(edit.body.code).toBe('NOT_OWNER');
    expect(voided.status).toBe(403);
    expect(voided.body.code).toBe('NOT_OWNER');
    expect(uncollectible.status).toBe(404);
    expect(memoryStorage.getInvoiceById(invoice.id)?.description).toBe('Original description');
    expect(memoryStorage.getInvoiceById(invoice.id)?.status).toBe('PENDING');
  });
});
