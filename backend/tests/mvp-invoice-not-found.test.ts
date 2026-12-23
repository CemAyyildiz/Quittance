import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'http';

const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';

let server: Server;
let baseUrl: string;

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

describe('MVP unknown invoice lookup', () => {
  it('returns INVOICE_NOT_FOUND for an unknown pay-link id', async () => {
    const response = await fetch(`${baseUrl}/api/invoices/missing-invoice`);
    const body = await response.json() as { success: boolean; code?: string; error?: string };

    expect(response.status).toBe(404);
    expect(body.success).toBe(false);
    expect(body.code).toBe('INVOICE_NOT_FOUND');
    expect(body.error).toBe('Invoice not found');
  });

  it('still returns a stored invoice for a valid id', async () => {
    const invoice = memoryStorage.createInvoice({
      sellerPublicKey: SELLER,
      amount: 4.25,
      assetCode: 'XLM',
      memo: 'FOUND-1',
    });

    const response = await fetch(`${baseUrl}/api/invoices/${invoice.id}`);
    const body = await response.json() as { success: boolean; data: { id: string; memo: string } };

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.id).toBe(invoice.id);
    expect(body.data.memo).toBe('FOUND-1');
  });
});
