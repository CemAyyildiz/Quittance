import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const OTHER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const { default: app } = await import('../src/server-mvp');
const { default: storage } = await import('../src/storage/memory-storage');
const { default: invoiceService } = await import('../src/services/invoice-memory.service');

const invoice = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  sellerPublicKey: SELLER,
  amount: 12.5,
  assetCode: 'XLM',
  memo: `BACKUP-${id}`,
  status: 'PAID',
  paymentTxHash: id.padEnd(64, 'a'),
  payerPublicKey: OTHER,
  ledger: 100,
  createdAt: '2026-11-20T10:00:00.000Z',
  paidAt: '2026-11-20T11:00:00.000Z',
  expiresAt: '2026-11-27T10:00:00.000Z',
  originalExpiresAt: '2026-11-27T10:00:00.000Z',
  expiryExtended: false,
  ...overrides,
});

const importRows = (rows: unknown) => request(app)
  .post('/api/invoices/import')
  .query({ sellerPublicKey: SELLER })
  .send(rows);

beforeEach(() => storage.clear());

describe('POST /api/invoices/import', () => {
  it('restores invoice fields and lookup indexes', async () => {
    const response = await importRows([invoice('one', { assetCode: 'USDC', assetIssuer: OTHER })]);
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      imported: 1,
      skipped: 0,
      skippedIds: [],
      rejected: 0,
      rejectedIds: [],
    });
    const restored = storage.getInvoiceById('one')!;
    expect(restored).toMatchObject({
      status: 'PAID', memo: 'BACKUP-one', amount: 12.5,
      assetCode: 'USDC', assetIssuer: OTHER, paymentTxHash: 'one'.padEnd(64, 'a'),
    });
    expect(restored.createdAt.toISOString()).toBe('2026-11-20T10:00:00.000Z');
    expect(storage.getInvoiceByMemo('BACKUP-one')?.id).toBe('one');
    expect(storage.getInvoiceByTxHash('one'.padEnd(64, 'a'))?.id).toBe('one');
  });

  it('rejects rows belonging to another wallet without rewriting them while still importing own rows (#1175)', async () => {
    const response = await importRows([
      invoice('own'),
      invoice('foreign', { sellerPublicKey: OTHER, sellerName: 'Connected Name' }),
    ]);

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      imported: 1,
      skipped: 0,
      skippedIds: [],
      rejected: 1,
      rejectedIds: ['foreign'],
    });
    expect(storage.getInvoiceById('own')?.sellerPublicKey).toBe(SELLER);
    expect(storage.getInvoiceById('foreign')).toBeUndefined();
    expect(storage.size()).toBe(1);
  });

  it('rejects a typed seller name instead of a Freighter public key (#1175)', async () => {
    const badWalletResponse = await request(app)
      .post('/api/invoices/import')
      .query({ sellerPublicKey: 'Alice Storefront' })
      .send([invoice('own')]);
    expect(badWalletResponse.status).toBe(400);
    expect(storage.size()).toBe(0);

    const rowWithNameKey = await importRows([
      invoice('own'),
      invoice('typed-name', { sellerPublicKey: 'Alice Storefront' }),
    ]);
    expect(rowWithNameKey.status).toBe(200);
    expect(rowWithNameKey.body.data).toEqual({
      imported: 1,
      skipped: 0,
      skippedIds: [],
      rejected: 1,
      rejectedIds: ['typed-name'],
    });
    expect(storage.getInvoiceById('typed-name')).toBeUndefined();
  });

  it('imports nothing and does not error on an empty backup array (#1175)', async () => {
    const response = await importRows([]);
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      imported: 0,
      skipped: 0,
      skippedIds: [],
      rejected: 0,
      rejectedIds: [],
    });
    expect(storage.size()).toBe(0);
  });

  it('rejects invalid rows and malformed JSON without writing', async () => {
    expect((await importRows([invoice('valid'), { id: 'bad' }])).status).toBe(400);
    const malformed = await request(app)
      .post('/api/invoices/import')
      .query({ sellerPublicKey: SELLER })
      .set('Content-Type', 'application/json')
      .send('[{"broken":');
    expect(malformed.status).toBe(400);
    expect(storage.size()).toBe(0);
  });

  it('skips existing IDs belonging to another seller and reports them without replacing fields', async () => {
    storage.createInvoice({ id: 'existing', sellerPublicKey: OTHER, amount: 1, memo: 'ORIGINAL' });
    const response = await importRows([invoice('new'), invoice('existing')]);
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      imported: 1,
      skipped: 1,
      skippedIds: ['existing'],
      rejected: 0,
      rejectedIds: [],
    });
    expect(storage.getInvoiceById('existing')?.sellerPublicKey).toBe(OTHER);
    expect(storage.getInvoiceById('existing')?.memo).toBe('ORIGINAL');
  });

  it('skips an already paid invoice on import and keeps its paid hash and status (#1174)', async () => {
    const paidHash = 'f'.repeat(64);
    storage.createInvoice({ id: 'paid-inv', sellerPublicKey: SELLER, amount: 25, memo: 'PAID-MEMO' });
    storage.markAsPaid('paid-inv', paidHash, OTHER, { ledger: 555, paidAt: new Date('2026-11-21T00:00:00.000Z') });

    const response = await importRows([
      invoice('paid-inv', {
        status: 'PENDING',
        paymentTxHash: undefined,
        payerPublicKey: undefined,
        ledger: undefined,
        paidAt: undefined,
        memo: 'PAID-MEMO',
        amount: 99,
      }),
      invoice('fresh-pending', {
        status: 'PENDING',
        paymentTxHash: undefined,
        payerPublicKey: undefined,
        ledger: undefined,
        paidAt: undefined,
        memo: 'FRESH-PENDING',
      }),
    ]);

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      imported: 1,
      skipped: 1,
      skippedIds: ['paid-inv'],
      rejected: 0,
      rejectedIds: [],
    });

    const paid = storage.getInvoiceById('paid-inv')!;
    expect(paid.status).toBe('PAID');
    expect(paid.paymentTxHash).toBe(paidHash);
    expect(paid.amount).toBe(25);

    const fresh = storage.getInvoiceById('fresh-pending')!;
    expect(fresh.status).toBe('PENDING');
    expect(fresh.sellerPublicKey).toBe(SELLER);
  });

  it('updates an existing pending invoice from a backup of that same pending invoice (#1174)', async () => {
    storage.createInvoice({
      id: 'pending-inv',
      sellerPublicKey: SELLER,
      amount: 10,
      memo: 'OLD-MEMO',
      description: 'Draft v1',
    });

    const response = await importRows([
      invoice('pending-inv', {
        status: 'PENDING',
        paymentTxHash: undefined,
        payerPublicKey: undefined,
        ledger: undefined,
        paidAt: undefined,
        amount: 45,
        memo: 'UPDATED-MEMO',
        description: 'Draft v2',
      }),
    ]);

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      imported: 1,
      skipped: 0,
      skippedIds: [],
      rejected: 0,
      rejectedIds: [],
    });
    const updated = storage.getInvoiceById('pending-inv')!;
    expect(updated.status).toBe('PENDING');
    expect(updated.amount).toBe(45);
    expect(updated.description).toBe('Draft v2');
    expect(updated.memo).toBe('UPDATED-MEMO');
    expect(storage.getInvoiceByMemo('OLD-MEMO')).toBeUndefined();
    expect(storage.getInvoiceByMemo('UPDATED-MEMO')?.id).toBe('pending-inv');
  });

  it('inserts a new pending id only when its seller is the connected wallet (#1174, #1175)', () => {
    const result = invoiceService.importInvoices(SELLER, [
      {
        id: 'own-pending',
        sellerPublicKey: SELLER,
        amount: 15,
        assetCode: 'XLM',
        memo: 'OWN-PEND',
        createdAt: '2026-11-20T10:00:00.000Z',
        expiresAt: '2026-11-27T10:00:00.000Z',
      },
      {
        id: 'other-pending',
        sellerPublicKey: OTHER,
        amount: 15,
        assetCode: 'XLM',
        memo: 'OTHER-PEND',
        createdAt: '2026-11-20T10:00:00.000Z',
        expiresAt: '2026-11-27T10:00:00.000Z',
      },
    ]);

    expect(result).toEqual({
      imported: 1,
      skipped: 0,
      skippedIds: [],
      rejected: 1,
      rejectedIds: ['other-pending'],
    });
    expect(storage.getInvoiceById('own-pending')?.status).toBe('PENDING');
    expect(storage.getInvoiceById('other-pending')).toBeUndefined();
  });

  it('rejects an open memo collision without partially inserting rows', async () => {
    storage.createInvoice({ id: 'existing', sellerPublicKey: SELLER, amount: 1, memo: 'TAKEN' });
    const response = await importRows([invoice('new'), invoice('collision', { memo: 'TAKEN' })]);
    expect(response.status).toBe(400);
    expect(storage.size()).toBe(1);
    expect(storage.getInvoiceById('new')).toBeUndefined();
  });

  it('rejects updating an existing pending invoice to PAID without paymentTxHash', async () => {
    storage.createInvoice({ id: 'pending-paid', sellerPublicKey: SELLER, amount: 10, memo: 'PEND-1' });
    const response = await importRows([
      invoice('pending-paid', {
        status: 'PAID',
        paymentTxHash: undefined,
        memo: 'PEND-1',
      }),
    ]);
    expect(response.status).toBe(400);
    const existing = storage.getInvoiceById('pending-paid')!;
    expect(existing.status).toBe('PENDING');
  });
});
