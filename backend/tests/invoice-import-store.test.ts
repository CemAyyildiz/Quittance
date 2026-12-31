/**
 * POST /api/invoices/import goes through the active invoice store (issue
 * #1212): with another store behind the service, nothing is written to the
 * app's in-memory storage, and store errors become HTTP answers.
 */
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { sellerAuthorization } from './seller-session-fixture';
import { createApp } from '../src/app';
import { MemoryStorage } from '../src/storage/memory-storage';
import { createInvoiceService } from '../src/services/invoice.service';
import type { InvoiceStore } from '../src/storage/storage-factory';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

const row = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  sellerPublicKey: SELLER,
  amount: 12.5,
  assetCode: 'XLM',
  memo: `STORE-${id}`,
  status: 'PAID',
  paymentTxHash: id.padEnd(64, 'a'),
  payerPublicKey: PAYER,
  ledger: 100,
  createdAt: '2026-11-20T10:00:00.000Z',
  paidAt: '2026-11-20T11:00:00.000Z',
  expiresAt: '2026-11-27T10:00:00.000Z',
  ...overrides,
});

function appWithStore(overrides: Partial<InvoiceStore> = {}) {
  const active = new MemoryStorage();
  const unused = new MemoryStorage();
  const calls: string[] = [];
  const store = new Proxy(active as unknown as InvoiceStore, {
    get(target, property, receiver) {
      if (property in overrides) return (overrides as any)[property];
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.push(String(property));
        return value.apply(target, args);
      };
    },
  });
  const { app } = createApp({
    invoiceService: createInvoiceService(async () => store),
    memoryStorage: unused,
  });
  const send = (rows: unknown) => request(app)
    .post('/api/invoices/import')
    .set('Authorization', sellerAuthorization(SELLER))
    .send(rows);
  return { active, unused, calls, send };
}

describe('invoice import through the invoice store', () => {
  it('reads and writes the active store, never the in-memory fallback', async () => {
    const { active, unused, calls, send } = appWithStore();
    const refund = {
      txHash: 'r'.repeat(64), paymentTxHash: 'one'.padEnd(64, 'a'), amount: '2.5', ledger: 101,
      refundedAt: '2026-11-21T10:00:00.000Z',
    };
    const response = await send([row('one', { refunds: [refund], refundedAmount: '2.5' })]);

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ imported: 1, skippedIds: [] });
    expect(calls).toEqual(expect.arrayContaining([
      'getInvoiceById', 'getInvoiceByMemo', 'getInvoiceByTxHash', 'importInvoices',
    ]));
    expect(unused.size()).toBe(0);
    expect(active.getInvoiceById('one')).toMatchObject({ memo: 'STORE-one', refundedAmount: '2.5' });
    // The partial refund hash is taken in the store that now owns the row.
    expect(active.getInvoiceByTxHash(refund.txHash)?.id).toBe('one');

    const again = await send([row('two', { refunds: [{ ...refund, paymentTxHash: 'two'.padEnd(64, 'a') }] })]);
    expect(again.status).toBe(400);
    expect(again.body.error).toMatch(/refund hash already in use/i);
    expect(active.getInvoiceById('two')).toBeUndefined();
  });

  it('skips ids the active store already has', async () => {
    const { active, send } = appWithStore();
    active.createInvoice({ id: 'kept', sellerPublicKey: SELLER, amount: 1, memo: 'ORIGINAL' });
    const response = await send([row('kept'), row('fresh')]);
    expect(response.body.data).toEqual({ imported: 1, skippedIds: ['kept'] });
    expect(active.getInvoiceById('kept')?.memo).toBe('ORIGINAL');
  });

  it.each([
    ['an id the store cannot hold', { code: '22P02' }, 400, 'INVALID_BACKUP'],
    ['a uniqueness conflict', { code: '23505' }, 400, undefined],
    ['an unexpected store failure', new Error('connection lost'), 500, undefined],
  ])('answers %s without hanging', async (_name, failure, status, code) => {
    const importInvoices = vi.fn(async () => { throw failure; });
    const { active, send } = appWithStore({ importInvoices });
    const response = await send([row('one')]);
    expect(importInvoices).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(status);
    expect(response.body.success).toBe(false);
    if (code) expect(response.body.code).toBe(code);
    expect(JSON.stringify(response.body)).not.toContain('connection lost');
    expect(active.size()).toBe(0);
  });

  it('answers 400 when a lookup rejects a malformed id', async () => {
    const getInvoiceById = vi.fn(async () => { throw Object.assign(new Error('invalid input syntax for type uuid'), { code: '22P02' }); });
    const { send } = appWithStore({ getInvoiceById });
    const response = await send([row('not-a-uuid')]);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_BACKUP');
  });
});
