import { sellerHeaders } from './seller-session-fixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const OTHER = 'GBRPYHIL2C4DBQMTG2K4QXEWSD72OPLZS4UAJWD6JMTHFS2U6PG4IGHA';
const getTransaction = vi.fn();

vi.mock('../src/services/stellar.service', () => ({
  default: { getTransaction: (hash: string) => getTransaction(hash) },
}));

const { default: app } = await import('../src/server-mvp');
const { default: storage } = await import('../src/storage/memory-storage');
const { getRefundReference } = await import('../src/utils/refund-reference');

let server: Server;
let baseUrl: string;

function seedInvoice(status: 'PENDING' | 'PAID' = 'PAID', amount = 12.5) {
  const invoice = storage.createInvoice({
    sellerPublicKey: SELLER,
    amount,
    assetCode: 'XLM',
    memo: `REFUND-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  if (status === 'PAID') storage.markAsPaid(invoice.id, 'a'.repeat(64), PAYER, { ledger: 100 });
  return storage.getInvoiceById(invoice.id)!;
}

function refundReceipt(
  memo: string,
  destination = PAYER,
  overrides: Record<string, unknown> = {},
  amount = '12.5000000',
  operationOverrides: Record<string, unknown> = {},
) {
  return {
    transaction: {
      successful: true,
      memo,
      memo_type: 'text',
      ledger_sequence: 101,
      created_at: '2026-11-24T14:00:00.000Z',
      ...overrides,
    },
    operations: [{
      type: 'payment',
      from: SELLER,
      to: destination,
      amount,
      asset_type: 'native',
      ...operationOverrides,
    }],
  };
}

async function refund(
  id: string,
  hash: string,
  amount = '12.5',
  paymentTxHash = 'a'.repeat(64),
) {
  const response = await fetch(`${baseUrl}/api/invoices/${id}/refund`, {
    method: 'POST',
    headers: sellerHeaders(SELLER, true),
    body: JSON.stringify({
      sellerPublicKey: SELLER,
      refundTxHash: hash,
      paymentTxHash,
      refundAmount: amount,
    }),
  });
  return { status: response.status, body: await response.json() as any };
}

beforeEach(async () => {
  storage.clear();
  getTransaction.mockReset();
  await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('MVP invoice refunds', () => {
  it('records a matching reversal while preserving the original payment hash', async () => {
    const invoice = seedInvoice();
    const refundHash = 'b'.repeat(64);
    getTransaction.mockResolvedValue(refundReceipt(getRefundReference(invoice.id)));

    const result = await refund(invoice.id, refundHash);

    expect(result.status).toBe(200);
    expect(result.body.data).toMatchObject({
      status: 'REFUNDED',
      paymentTxHash: 'a'.repeat(64),
      refundTxHash: refundHash,
      refundLedger: 101,
      refundedAmount: '12.5',
      refunds: [{ txHash: refundHash, paymentTxHash: 'a'.repeat(64), amount: '12.5' }],
    });
    expect(result.body.data.refundReference).toBe(getRefundReference(invoice.id));
  });

  it('rejects a wrong destination without changing the invoice', async () => {
    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(refundReceipt(getRefundReference(invoice.id), OTHER));

    const result = await refund(invoice.id, 'c'.repeat(64));

    expect(result.status).toBe(400);
    expect(result.body.code).toBe('REFUND_MISMATCH');
    expect(storage.getInvoiceById(invoice.id)?.status).toBe('PAID');
  });

  it('rejects a refund in the wrong asset', async () => {
    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(refundReceipt(
      getRefundReference(invoice.id),
      PAYER,
      {},
      '12.5000000',
      { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: OTHER },
    ));

    const result = await refund(invoice.id, 'c'.repeat(64));

    expect(result.status).toBe(400);
    expect(result.body.code).toBe('REFUND_MISMATCH');
  });

  it('rejects a refund sent from an account other than the seller', async () => {
    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(refundReceipt(
      getRefundReference(invoice.id),
      PAYER,
      {},
      '12.5000000',
      { from: OTHER },
    ));

    const result = await refund(invoice.id, 'c'.repeat(64));

    expect(result.status).toBe(400);
    expect(result.body.code).toBe('REFUND_MISMATCH');
  });

  it('rejects a pending invoice before contacting Horizon', async () => {
    const invoice = seedInvoice('PENDING');
    const result = await refund(invoice.id, 'd'.repeat(64));

    expect(result.status).toBe(400);
    expect(result.body.code).toBe('INVOICE_NOT_PAID');
    expect(getTransaction).not.toHaveBeenCalled();
  });

  it('rejects a second refund and keeps the first refund hash', async () => {
    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(refundReceipt(getRefundReference(invoice.id)));
    expect((await refund(invoice.id, 'e'.repeat(64))).status).toBe(200);

    const second = await refund(invoice.id, 'f'.repeat(64));
    expect(second.body.code).toBe('ALREADY_REFUNDED');
    expect(storage.getInvoiceById(invoice.id)?.refundTxHash).toBe('e'.repeat(64));
    expect(getTransaction).toHaveBeenCalledTimes(1);
  });

  it('rejects failed transactions and non-text refund memos', async () => {
    const invoice = seedInvoice();
    getTransaction.mockResolvedValue(refundReceipt(
      getRefundReference(invoice.id),
      PAYER,
      { successful: false },
    ));
    expect((await refund(invoice.id, '1'.repeat(64))).body.code).toBe('REFUND_FAILED');

    getTransaction.mockResolvedValue(refundReceipt(
      getRefundReference(invoice.id),
      PAYER,
      { memo_type: 'hash' },
    ));
    expect((await refund(invoice.id, '2'.repeat(64))).body.code).toBe('REFUND_MISMATCH');

    getTransaction.mockResolvedValue(refundReceipt(invoice.memo));
    expect((await refund(invoice.id, '3'.repeat(64))).body.code).toBe('REFUND_MISMATCH');
    expect(storage.getInvoiceById(invoice.id)?.status).toBe('PAID');
  });

  it('records partial refunds against the chosen payment until the total is returned', async () => {
    const invoice = seedInvoice();
    getTransaction.mockImplementation(async (hash: string) => refundReceipt(
      getRefundReference(invoice.id),
      PAYER,
      {},
      hash === '3'.repeat(64) ? '2.5' : '5',
    ));

    const first = await refund(invoice.id, '3'.repeat(64), '2.5');
    const second = await refund(invoice.id, '4'.repeat(64), '5');
    const third = await refund(invoice.id, '5'.repeat(64), '5');

    expect(first.body.data.status).toBe('PARTIALLY_REFUNDED');
    expect(second.body.data.refundedAmount).toBe('7.5');
    expect(third.body.data).toMatchObject({ status: 'REFUNDED', refundedAmount: '12.5' });
  });

  it('sums three partial refunds exactly in stroops', async () => {
    const invoice = seedInvoice('PAID', 10);
    storage.updateInvoice(invoice.id, {
      payments: [{ txHash: 'a'.repeat(64), amount: '10', payerPublicKey: PAYER, ledger: 100, paidAt: new Date() }],
    });
    const amounts = ['3.3333333', '3.3333333', '3.3333334'];
    getTransaction.mockImplementation(async (hash: string) => {
      const index = ['6', '7', '8'].indexOf(hash[0]);
      return refundReceipt(getRefundReference(invoice.id), PAYER, {}, amounts[index]);
    });

    const first = await refund(invoice.id, '6'.repeat(64), amounts[0]);
    const second = await refund(invoice.id, '7'.repeat(64), amounts[1]);
    const third = await refund(invoice.id, '8'.repeat(64), amounts[2]);

    expect(first.body.data.status).toBe('PARTIALLY_REFUNDED');
    expect(second.body.data.status).toBe('PARTIALLY_REFUNDED');
    expect(third.body.data).toMatchObject({ status: 'REFUNDED', refundedAmount: '10' });
  });

  it('is idempotent per refund hash', async () => {
    const invoice = seedInvoice();
    const refundHash = '9'.repeat(64);
    getTransaction.mockResolvedValue(refundReceipt(getRefundReference(invoice.id)));

    const first = await refund(invoice.id, refundHash);
    const repeat = await refund(invoice.id, refundHash);

    expect(first.status).toBe(200);
    expect(repeat.status).toBe(200);
    expect(repeat.body.data.refundedAmount).toBe('12.5');
    expect(repeat.body.data.refunds).toHaveLength(1);
    expect(getTransaction).toHaveBeenCalledTimes(1);
  });

  it('rejects over-refunds and concurrent refunds cannot exceed the payment', async () => {
    const invoice = seedInvoice();
    getTransaction.mockImplementation(async () => (
      refundReceipt(getRefundReference(invoice.id), PAYER, {}, '8')
    ));

    const results = await Promise.all([
      refund(invoice.id, '6'.repeat(64), '8'),
      refund(invoice.id, '7'.repeat(64), '8'),
    ]);

    expect(results.filter((result) => result.status === 200)).toHaveLength(1);
    expect(results.filter((result) => result.status >= 400)).toHaveLength(1);
          expect(storage.getInvoiceById(invoice.id)?.refundedAmount).toBe(80_000_000n);
  });

  it('caps each refund at the selected payment when an invoice has multiple payers', async () => {
    const invoice = seedInvoice();
    storage.updateInvoice(invoice.id, {
      paymentTxHash: 'b'.repeat(64),
      payments: [
        { txHash: 'a'.repeat(64), amount: '5', payerPublicKey: PAYER, ledger: 100, paidAt: new Date() },
        { txHash: 'b'.repeat(64), amount: '7.5', payerPublicKey: OTHER, ledger: 101, paidAt: new Date() },
      ],
      receivedAmount: '12.5',
    });
    getTransaction.mockImplementation(async () => refundReceipt(
      getRefundReference(invoice.id),
      PAYER,
      {},
      '5',
    ));

    const invalid = await refund(invoice.id, '8'.repeat(64), '5.1', 'a'.repeat(64));
    expect(invalid.body.code).toBe('REFUND_MISMATCH');

    const valid = await refund(invoice.id, '9'.repeat(64), '5', 'a'.repeat(64));
    expect(valid.body.data).toMatchObject({
      status: 'PARTIALLY_REFUNDED',
      refunds: [{ paymentTxHash: 'a'.repeat(64), amount: '5' }],
    });
  });

  it('rejects a refund hash that is a payment hash of another invoice', async () => {
    const invoice = seedInvoice();
    const otherPaymentHash = 'b'.repeat(64);
    const other = storage.createInvoice({
      sellerPublicKey: SELLER,
      amount: 5,
      assetCode: 'XLM',
      memo: `OTHER-${Date.now()}`,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    storage.markAsPaid(other.id, otherPaymentHash, PAYER, { ledger: 99 });

    const result = await refund(invoice.id, otherPaymentHash);

    expect(result.status).toBe(400);
    expect(result.body.code).toBe('TX_HASH_ALREADY_USED');
  });

  it('accepts an unconditional claimable-balance refund to the payer', async () => {
    const invoice = seedInvoice();
    const refundHash = 'c'.repeat(64);
    getTransaction.mockResolvedValue({
      transaction: {
        successful: true,
        memo: getRefundReference(invoice.id),
        memo_type: 'text',
        ledger_sequence: 101,
        created_at: '2026-11-24T14:00:00.000Z',
      },
      operations: [{
        type: 'create_claimable_balance',
        source_account: SELLER,
        asset: 'native',
        amount: '12.5000000',
        claimants: [{ destination: PAYER, predicate: { unconditional: true } }],
      }],
    });

    const result = await refund(invoice.id, refundHash);

    expect(result.status).toBe(200);
    expect(result.body.data).toMatchObject({ status: 'REFUNDED', refundedAmount: '12.5' });
  });
});
