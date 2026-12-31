import { describe, it, expect, beforeEach } from 'vitest';
import memoryStorage from '../memory-storage';

describe('MemoryStorage.getStats pending vs expired (#1151)', () => {
  beforeEach(() => {
    memoryStorage.clear();
  });

  it('excludes expired PENDING invoices from pending_invoices without affecting PAID invoices', async () => {
    const sellerKey = `G${'A'.repeat(55)}`;
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 3_600_000);

    const activePending = await memoryStorage.createInvoice({
      sellerPublicKey: sellerKey,
      amount: 10,
      assetCode: 'XLM',
      memo: 'ACTIVE1',
      expiresAt: future,
    });
    expect(activePending.status).toBe('PENDING');

    const expiredPending = await memoryStorage.createInvoice({
      sellerPublicKey: sellerKey,
      amount: 20,
      assetCode: 'XLM',
      memo: 'EXPIRED1',
      expiresAt: past,
    });
    expect(expiredPending.status).toBe('PENDING');

    const paidWithPastExpiry = await memoryStorage.createInvoice({
      sellerPublicKey: sellerKey,
      amount: 30,
      assetCode: 'XLM',
      memo: 'PAID1',
      expiresAt: past,
    });
    await memoryStorage.updateInvoice(paidWithPastExpiry.id, {
      status: 'PAID',
      paymentTxHash: 'a'.repeat(64),
    });

    const stats = memoryStorage.getStats(sellerKey);
    expect(stats.pending_invoices).toBe(1);
    expect(stats.expired_invoices).toBe(1);
    expect(stats.paid_invoices).toBe(1);
    expect(stats.total_invoices).toBe(3);
  });
});
