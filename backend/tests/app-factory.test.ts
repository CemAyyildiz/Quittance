import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import type { MemoryStorage } from '../src/storage/memory-storage';

const invoice = {
  id: 'factory-invoice',
  sellerPublicKey: 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H',
  sellerName: 'Factory seller',
  amount: 1,
  assetCode: 'XLM',
  memo: 'factory-test',
  status: 'PENDING',
  createdAt: new Date(),
  expiresAt: new Date(Date.now() + 60_000),
  originalExpiresAt: new Date(Date.now() + 60_000),
  expiryExtended: false,
  payments: [],
  receivedAmount: '0',
  remainingAmount: '1',
};

function appWithInvoice(value: typeof invoice | null) {
  const service = {
    getInvoiceById: vi.fn(async () => value),
    expireIfDue: vi.fn(async (current: typeof invoice | null) => current),
  };
  const app = createApp({
    invoiceService: service as never,
    memoryStorage: {} as MemoryStorage,
  }).app;
  return { app, service };
}

describe('createApp', () => {
  it('gives independently created apps independent in-memory stores', async () => {
    const first = createApp();
    const second = createApp();
    first.memoryStorage.createInvoice({
      id: 'isolated-factory-invoice',
      sellerPublicKey: invoice.sellerPublicKey,
      sellerName: invoice.sellerName,
      amount: invoice.amount,
      assetCode: invoice.assetCode,
      memo: invoice.memo,
      expiresAt: invoice.expiresAt,
      originalExpiresAt: invoice.originalExpiresAt,
    });

    const [found, missing] = await Promise.all([
      request(first.app).get('/api/invoices/isolated-factory-invoice'),
      request(second.app).get('/api/invoices/isolated-factory-invoice'),
    ]);

    expect(found.status).toBe(200);
    expect(missing.status).toBe(404);
  });

  it('creates isolated applications with independently injected invoice state', async () => {
    const first = appWithInvoice(invoice);
    const second = appWithInvoice(null);

    const [found, missing] = await Promise.all([
      request(first.app).get('/api/invoices/factory-invoice'),
      request(second.app).get('/api/invoices/factory-invoice'),
    ]);

    expect(found.status).toBe(200);
    expect(missing.status).toBe(404);
    expect(first.service.getInvoiceById).toHaveBeenCalledOnce();
    expect(second.service.getInvoiceById).toHaveBeenCalledOnce();
  });

  it('registers the documented Stellar read routes', async () => {
    const { app } = appWithInvoice(null);
    const response = await request(app).get('/api/openapi.json');

    expect(response.status).toBe(200);
    expect(response.body.paths).toHaveProperty('/api/stellar/account');
    expect(response.body.paths).toHaveProperty('/api/stellar/payments');
    expect(response.body.paths).toHaveProperty('/api/stellar/transaction/{hash}');
  });
});

describe('Horizon-backed Stellar routes', () => {
  it('validates account and hash inputs and serves real service results', async () => {
    const stellarService = {
      loadAccount: vi.fn(async () => ({ sequence: '81', subentry_count: 2 })),
      getBalance: vi.fn(async () => [{ assetCode: 'XLM', balance: '12.5' }]),
      getRecentPayments: vi.fn(async () => [{
        id: 'payment-1', txHash: 'a'.repeat(64), from: 'payer', to: 'seller', amount: '1',
        assetCode: 'XLM', ledger: 81, createdAt: new Date().toISOString(),
      }]),
      getTransaction: vi.fn(async () => ({ transaction: { hash: 'a'.repeat(64) }, operations: [] })),
    };
    const app = createApp({ stellarService: stellarService as never }).app;
    const publicKey = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';

    const account = await request(app).get(`/api/stellar/account?publicKey=${publicKey}`);
    const payments = await request(app).get(`/api/stellar/payments?publicKey=${publicKey}&limit=4`);
    const transaction = await request(app).get(`/api/stellar/transaction/${'a'.repeat(64)}`);
    const invalidAccount = await request(app).get('/api/stellar/account?publicKey=EXAMPLE');
    const invalidHash = await request(app).get('/api/stellar/transaction/not-a-hash');

    expect(account.status).toBe(200);
    expect(account.body.data).toMatchObject({ publicKey, sequence: '81', balances: [{ assetCode: 'XLM', balance: '12.5' }] });
    expect(payments.status).toBe(200);
    expect(payments.body.data).toHaveLength(1);
    expect(transaction.status).toBe(200);
    expect(invalidAccount.status).toBe(400);
    expect(invalidHash.status).toBe(400);
    expect(stellarService.getRecentPayments).toHaveBeenCalledWith(publicKey, 4);
  });
});
