import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'http';
import { sellerHeaders } from './seller-session-fixture';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const OTHER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');

let server: Server;
let baseUrl: string;
let memoCounter = 0;

async function call(
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: unknown,
  session: string | null = SELLER,
) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: sellerHeaders(session ?? undefined, body !== undefined),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: (await response.json()) as any };
}

function seed() {
  memoCounter += 1;
  return memoryStorage.createInvoice({
    sellerPublicKey: SELLER,
    amount: 10,
    assetCode: 'XLM',
    memo: `EDIT-${memoCounter}`,
    description: 'Original description',
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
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
  it('lets the signed-in seller edit a pending description', async () => {
    const invoice = seed();
    const result = await call('PATCH', `/api/invoices/${invoice.id}`, {
      description: 'Updated description',
    });

    expect(result.status).toBe(200);
    expect(result.body.data.description).toBe('Updated description');
    expect(memoryStorage.getInvoiceById(invoice.id)?.description).toBe('Updated description');
  });

  it('returns 401 without a seller session', async () => {
    const invoice = seed();
    const result = await call(
      'PATCH',
      `/api/invoices/${invoice.id}`,
      { sellerPublicKey: SELLER, description: 'No session' },
      null,
    );

    expect(result.status).toBe(401);
    expect(memoryStorage.getInvoiceById(invoice.id)?.description).toBe('Original description');
  });

  it('returns 404 for another seller, even with the owner key in the body', async () => {
    const invoice = seed();

    const edit = await call(
      'PATCH',
      `/api/invoices/${invoice.id}`,
      { sellerPublicKey: SELLER, description: 'Changed' },
      OTHER,
    );
    const voided = await call('POST', `/api/invoices/${invoice.id}/cancel`, undefined, OTHER);
    const uncollectible = await call('POST', `/api/invoices/${invoice.id}/uncollectible`, undefined, OTHER);

    expect(edit.status).toBe(404);
    expect(edit.body.code).toBe('INVOICE_NOT_FOUND');
    expect(voided.status).toBe(404);
    expect(uncollectible.status).toBe(404);
    expect(memoryStorage.getInvoiceById(invoice.id)?.description).toBe('Original description');
    expect(memoryStorage.getInvoiceById(invoice.id)?.status).toBe('PENDING');
  });

  it('returns 404 for a missing invoice', async () => {
    const result = await call('PATCH', '/api/invoices/does-not-exist', { description: 'x' });
    expect(result.status).toBe(404);
    expect(result.body.code).toBe('INVOICE_NOT_FOUND');
  });

  it('rejects a description that is too long or not a string', async () => {
    const invoice = seed();
    const tooLong = await call('PATCH', `/api/invoices/${invoice.id}`, { description: 'a'.repeat(501) });
    const notString = await call('PATCH', `/api/invoices/${invoice.id}`, { description: 42 });

    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('INVALID_DESCRIPTION');
    expect(notString.status).toBe(400);
    expect(notString.body.code).toBe('INVALID_DESCRIPTION');
  });

  it('refuses to edit an invoice that is no longer pending', async () => {
    const invoice = seed();
    expect((await call('POST', `/api/invoices/${invoice.id}/cancel`)).status).toBe(200);

    const result = await call('PATCH', `/api/invoices/${invoice.id}`, { description: 'Late' });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe('NOT_EDITABLE');
  });
});
