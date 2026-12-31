import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryStorage, type Invoice } from '../memory-storage';
import { PostgresStorage } from '../postgres-storage';
import type { InvoiceStore } from '../storage-factory';
import { getConfig } from '../../config/env';

type Store = InvoiceStore & { importInvoices(rows: Invoice[]): void | Promise<void> };
type Fixture = { store: Store; close?: () => Promise<void> };
type Factory = () => Fixture | Promise<Fixture>;
const { invoiceTestDatabaseUrl: DB_URL, requireInvoiceTestDatabase } = getConfig();
const seller = 'GSELLER';
const payer = 'GPAYER';
const input = { sellerPublicKey: seller, amount: 1.2345678, assetCode: 'XLM', memo: 'contract' };
const expiresAt = new Date('2035-12-20T12:00:00.000Z');
const paidAt = new Date('2026-12-21T10:00:00.000Z');

function describeInvoiceStore(name: string, factory: Factory, concurrent = false) {
  describe(name, () => {
    let fixture: Fixture;
    beforeEach(async () => { fixture = await factory(); });
    afterEach(async () => { await fixture?.close?.(); });

    it('creates, reads and updates with identical optional and numeric fields', async () => {
      const { store } = fixture;
      const created = await store.createInvoice({ ...input, expiresAt });
      expect({ ...created, id: undefined, createdAt: undefined }).toEqual({
        ...input,
        id: undefined,
        createdAt: undefined,
        status: 'PENDING',
        expiresAt,
        originalExpiresAt: expiresAt,
        expiryExtended: false,
        payments: [],
        receivedAmount: '0',
        refunds: [],
        refundedAmount: '0',
      });
      expect(created.createdAt).toBeInstanceOf(Date);
      expect(await store.getInvoiceById(created.id)).toEqual(created);
      expect(await store.getInvoiceByMemo(input.memo)).toEqual(created);
      const extended = await store.updateInvoice(created.id, { expiryExtended: true });
      expect(extended).toMatchObject({ expiryExtended: true, originalExpiresAt: expiresAt });
      expect(await store.getInvoiceById(randomUUID())).toBeUndefined();
      expect(await store.getInvoiceByMemo('missing')).toBeUndefined();
      expect(await store.getInvoiceByTxHash('missing')).toBeUndefined();
    });

    it('settles once, looks up the payment, and records a refund', async () => {
      const { store } = fixture;
      const invoice = await store.createInvoice(input);
      await expect(Promise.resolve().then(() => store.markAsPaid(invoice.id, 'pay', payer))).rejects.toThrow(/ledger/i);

      const updates = concurrent
        ? await Promise.all([
          store.markAsPaid(invoice.id, 'pay-a', payer, { ledger: 123, paidAt }),
          store.markAsPaid(invoice.id, 'pay-b', payer, { ledger: 124, paidAt }),
        ])
        : [
          await store.markAsPaid(invoice.id, 'pay-a', payer, { ledger: 123, paidAt }),
          await store.markAsPaid(invoice.id, 'pay-b', payer, { ledger: 124, paidAt }),
        ];
      const settled = await store.getInvoiceById(invoice.id);
      expect(updates).toEqual([settled, settled]);
      expect(settled).toMatchObject({ status: 'PAID', payerPublicKey: payer, paidAt });
      expect(await store.getInvoiceByTxHash(settled!.paymentTxHash!)).toEqual(settled);

      const refunded = await store.markAsRefunded(invoice.id, 'refund', { ledger: 125, refundedAt: paidAt });
      expect(refunded).toMatchObject({ status: 'REFUNDED', refundTxHash: 'refund', refundLedger: 125, refundedAt: paidAt });
      expect(await store.getInvoiceByTxHash('refund')).toEqual(refunded);
      expect((await store.getStatusHistory!(invoice.id)).map(event => event.status)).toEqual(['CREATED', 'PAID', 'REFUNDED']);
    });

    it('records partial refunds once each and never past the payment', async () => {
      const { store } = fixture;
      const invoice = await store.createInvoice({ ...input, memo: 'refunds', expiresAt });
      const paid = await store.markAsPaid(invoice.id, 'pay-r', payer, { ledger: 123, paidAt });
      const first = { txHash: 'refund-1', paymentTxHash: 'pay-r', amount: '0.2345678', ledger: 130, refundedAt: paidAt };

      const partial = await store.recordRefund(invoice.id, first);
      expect(partial).toMatchObject({ status: 'PARTIALLY_REFUNDED', refundTxHash: 'refund-1', refundLedger: 130 });
      expect(Number(partial!.refundedAmount)).toBeCloseTo(0.2345678, 7);
      expect(partial!.refunds ?? []).toHaveLength(1);

      // The same hash again changes nothing; the same hash with other values is refused.
      expect((await store.recordRefund(invoice.id, first))!.refunds ?? []).toHaveLength(1);
      expect(await store.recordRefund(invoice.id, { ...first, amount: '0.1' })).toBeUndefined();
      // More than what is left of the payment, an unknown payment, and a payment hash are refused.
      expect(await store.recordRefund(invoice.id, { ...first, txHash: 'refund-2', amount: '1.1' })).toBeUndefined();
      expect(await store.recordRefund(invoice.id, { ...first, txHash: 'refund-2', paymentTxHash: 'other' })).toBeUndefined();
      expect(await store.recordRefund(invoice.id, { ...first, txHash: paid!.paymentTxHash! })).toBeUndefined();

      const full = await store.recordRefund(invoice.id, { ...first, txHash: 'refund-3', amount: '1', ledger: 131 });
      expect(full).toMatchObject({ status: 'REFUNDED', refundTxHash: 'refund-3', refundLedger: 131 });
      expect(Number(full!.refundedAmount)).toBeCloseTo(1.2345678, 7);
      expect(full!.refunds!.map((refund: { txHash: string }) => refund.txHash)).toEqual(['refund-1', 'refund-3']);
      expect(await store.recordRefund(invoice.id, { ...first, txHash: 'refund-4', amount: '0.0000001' })).toBeUndefined();
    });

    it('lists and counts expired and pending invoices for the seller', async () => {
      const { store } = fixture;
      await store.createInvoice({ ...input, expiresAt: new Date('2000-01-01') });
      await store.createInvoice({ ...input, memo: 'fresh', expiresAt });
      expect(await store.markExpiredInvoices()).toBe(1);
      expect(await store.markExpiredInvoices()).toBe(0);
      expect((await store.getAllInvoices({ status: 'EXPIRED' })).map(invoice => invoice.memo)).toEqual([input.memo]);
      expect(await store.getStats(seller)).toMatchObject({
        total_invoices: 2, expired_invoices: 1, pending_invoices: 1, paid_invoices: 0, total_revenue: 0,
      });
    });

    it('imports a backup and keeps memo, payment and refund lookups', async () => {
      const { store } = fixture;
      const invoice: Invoice = {
        ...input, id: randomUUID(), status: 'REFUNDED', createdAt: paidAt,
        expiresAt, originalExpiresAt: expiresAt, expiryExtended: false,
        payments: [], receivedAmount: '0', sellerName: 'Example shop',
        lineItems: [{ label: 'Service', quantity: 1, unitPrice: input.amount }],
        paymentTxHash: 'imported-payment', refundTxHash: 'imported-refund',
        refundedAt: paidAt, refundLedger: 123,
        refunds: [], refundedAmount: '0',
      };
      await store.importInvoices([invoice]);
      await store.importInvoices([invoice]);
      expect(await store.getAllInvoices()).toHaveLength(1);
      expect(await store.getInvoiceByMemo(invoice.memo)).toEqual(invoice);
      expect(await store.getInvoiceByTxHash('imported-payment')).toEqual(invoice);
      expect(await store.getInvoiceByTxHash('imported-refund')).toEqual(invoice);
      const history = await store.getStatusHistory!(invoice.id);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ status: 'REFUNDED', txHash: 'imported-refund' });
    });

    it('finds an invoice by a partial payment hash and by a partial refund hash', async () => {
      const { store } = fixture;
      const invoice = await store.createInvoice({ ...input, amount: 2, memo: 'partial-hashes' });
      await store.createInvoice({ ...input, memo: 'bystander' });
      await store.recordPayment(invoice.id, { txHash: 'part-1', amount: '1', payerPublicKey: payer, ledger: 11, paidAt }, '1', false);
      // Not settled yet, and the hash is already taken.
      expect(await store.getInvoiceByTxHash('part-1')).toMatchObject({ id: invoice.id, status: 'PENDING' });
      await store.recordPayment(invoice.id, { txHash: 'part-2', amount: '1', payerPublicKey: payer, ledger: 12, paidAt }, '2', true);
      expect(await store.getInvoiceByTxHash('part-1')).toMatchObject({ id: invoice.id, status: 'PAID' });
      expect(await store.getInvoiceByTxHash('part-2')).toMatchObject({ id: invoice.id });
      expect(await store.getInvoiceByTxHash('part')).toBeUndefined();

      const refunded = await store.recordRefund(invoice.id, {
        txHash: 'part-refund-1', paymentTxHash: 'part-1', amount: '0.5', ledger: 20, refundedAt: paidAt,
      });
      expect(refunded).toMatchObject({ status: 'PARTIALLY_REFUNDED' });
      await store.recordRefund(invoice.id, {
        txHash: 'part-refund-2', paymentTxHash: 'part-2', amount: '0.25', ledger: 21, refundedAt: paidAt,
      });
      // The first refund hash is no longer the invoice's latest one.
      expect(await store.getInvoiceByTxHash('part-refund-1')).toMatchObject({ id: invoice.id });
      expect(await store.getInvoiceByTxHash('part-refund-2')).toMatchObject({ id: invoice.id });
    });

    it('imports partial refunds and claim details and keeps enforcing the refund limit', async () => {
      const { store } = fixture;
      const refund = { txHash: 'imported-part-refund', paymentTxHash: 'imported-pay', amount: '0.5', ledger: 140, refundedAt: paidAt };
      const invoice: Invoice = {
        ...input, amount: 2, memo: 'imported-partial', id: randomUUID(), status: 'PAID', createdAt: paidAt,
        expiresAt, originalExpiresAt: expiresAt, expiryExtended: false,
        payments: [], receivedAmount: '0',
        paymentTxHash: 'imported-pay', payerPublicKey: payer, ledger: 139, paidAt,
        claimableBalanceId: 'balance-1', claimTxHash: 'imported-claim',
        claimableReclaimAt: expiresAt, claimableReclaimedAt: paidAt,
        refunds: [refund], refundedAmount: '0.5',
      };
      await store.importInvoices([invoice]);
      await store.importInvoices([invoice]);

      const restored = await store.getInvoiceById(invoice.id);
      expect(restored).toEqual(invoice);
      expect(await store.getInvoiceByTxHash('imported-part-refund')).toEqual(invoice);
      expect(await store.getInvoiceByTxHash('imported-claim')).toEqual(invoice);

      // 0.5 of the 2 is already refunded: 1.6 more does not fit, 1.5 does.
      const next = { ...refund, txHash: 'imported-next-refund', ledger: 141 };
      expect(await store.recordRefund(invoice.id, { ...next, amount: '1.6' })).toBeUndefined();
      const full = await store.recordRefund(invoice.id, { ...next, amount: '1.5' });
      expect(full).toMatchObject({ status: 'REFUNDED' });
      expect(full!.refunds!.map((item: { txHash: string }) => item.txHash))
        .toEqual(['imported-part-refund', 'imported-next-refund']);
    });

    it('applies one exact late payment atomically to an expired invoice', async () => {
      const { store } = fixture;
      if (!store.recordUnmatchedPayment || !store.applyUnmatchedPayment) return;
      const invoice = await store.createInvoice({ ...input, memo: 'late-apply', expiresAt: new Date('2000-01-01') });
      await store.markExpiredInvoices();
      const unmatched = await store.recordUnmatchedPayment({
        sellerPublicKey: seller, txHash: 'c'.repeat(64), ledger: 456, payerPublicKey: payer,
        assetCode: 'XLM', amount: '1.2345678', memo: 'late-apply', invoiceId: invoice.id, reason: 'late',
      });
      const applied = await store.applyUnmatchedPayment(unmatched.id, seller);
      expect(applied?.invoice).toMatchObject({ id: invoice.id, status: 'PAID', paymentTxHash: 'c'.repeat(64), receivedAmount: '1.2345678' });
      expect(applied?.unmatchedPayment).toMatchObject({ id: unmatched.id, status: 'applied' });
      expect(await store.applyUnmatchedPayment(unmatched.id, seller)).toBeUndefined();
    });

    it('keeps an extended unpaid invoice pending when expiry runs', async () => {
      const { store } = fixture;
      const invoice = await store.createInvoice({ ...input, expiresAt: new Date('2000-01-01') });
      const extend = () => store.updateInvoice(invoice.id, { expiresAt, expiryExtended: true });
      if (concurrent) {
        await Promise.all([store.markExpiredInvoices(), extend()]);
      } else {
        await store.markExpiredInvoices();
        await extend();
      }
      expect(await store.getInvoiceById(invoice.id)).toMatchObject({ status: 'PENDING', expiresAt, expiryExtended: true });
      expect(await store.markExpiredInvoices()).toBe(0);
    });

    it('finds the invoices an account paid, including partial payments', async () => {
      const { store } = fixture;
      const other = 'GOTHERPAYER';
      const full = await store.createInvoice({ ...input, memo: 'full' });
      await store.markAsPaid(full.id, 'pay-full', payer, { ledger: 10, paidAt });
      const shared = await store.createInvoice({ ...input, amount: 2, memo: 'shared' });
      const later = new Date(paidAt.getTime() + 60_000);
      await store.recordPayment(shared.id, { txHash: 'part-a', amount: '1', payerPublicKey: other, ledger: 11, paidAt }, '1', false);
      await store.recordPayment(shared.id, { txHash: 'part-b', amount: '1', payerPublicKey: payer, ledger: 12, paidAt: later }, '2', true);
      await store.createInvoice({ ...input, memo: 'unpaid' });

      const mine = await store.getInvoicesByPayer(payer, { limit: 10, offset: 0 });
      expect(mine.total).toBe(2);
      expect(mine.invoices.map((invoice) => invoice.memo).sort()).toEqual(['full', 'shared']);
      const theirs = await store.getInvoicesByPayer(other, { limit: 10, offset: 0 });
      expect(theirs.invoices.map((invoice) => invoice.memo)).toEqual(['shared']);
      const page = await store.getInvoicesByPayer(payer, { limit: 1, offset: 1 });
      expect(page).toMatchObject({ total: 2 });
      expect(page.invoices).toHaveLength(1);
      expect(await store.getInvoicesByPayer('GNOBODY', { limit: 10, offset: 0 })).toEqual({ invoices: [], total: 0 });
    });

    it('preserves a unique memo when creates compete', async () => {
      const { store } = fixture;
      const create = () => Promise.resolve().then(() => store.createInvoice(input));
      const results = await Promise.allSettled([create(), create()]);
      expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(await store.getAllInvoices()).toHaveLength(1);
      expect(await store.getInvoiceByMemo(input.memo)).toBeDefined();
    });
  });
}

describeInvoiceStore('Memory invoice store', () => ({ store: new MemoryStorage() }));

if (DB_URL) {
  describeInvoiceStore('Postgres invoice store', async () => {
    const schema = 'invoice_contract_' + randomUUID().replaceAll('-', '');
    const admin = new Pool({ connectionString: DB_URL, connectionTimeoutMillis: 3_000 });
    const db = new Pool({ connectionString: DB_URL, options: '-c search_path=' + schema, connectionTimeoutMillis: 3_000 });
    const close = async () => {
      await db.end();
      try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      finally { await admin.end(); }
    };
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await db.query(readFileSync(resolve(__dirname, '../../../../db/schema.sql'), 'utf8'));
      return { store: new PostgresStorage(db), close };
    } catch (error) {
      await close();
      throw error;
    }
  }, true);
} else if (requireInvoiceTestDatabase) {
  throw new Error('INVOICE_TEST_DATABASE_URL is required for Postgres contract tests.');
}
