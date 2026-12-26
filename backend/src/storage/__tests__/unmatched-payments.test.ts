import { describe, expect, it } from 'vitest';
import { MemoryStorage } from '../memory-storage';

const entry = {
  sellerPublicKey: 'seller-a', txHash: 'a'.repeat(64), ledger: 123, payerPublicKey: 'payer-a',
  assetCode: 'XLM', amount: '0.25', reason: 'overpaid' as const,
};

describe('unmatched payment storage', () => {
  it('deduplicates by transaction hash and scopes listings and resolution to the seller', () => {
    const store = new MemoryStorage();
    const first = store.recordUnmatchedPayment(entry);
    expect(store.recordUnmatchedPayment({ ...entry, amount: '0.5' })).toEqual(first);
    expect(store.listUnmatchedPayments('seller-a')).toHaveLength(1);
    expect(store.listUnmatchedPayments('seller-b')).toHaveLength(0);
    expect(store.resolveUnmatchedPayment(first.id, 'seller-b', { status: 'dismissed', note: 'no access' })).toBeUndefined();
    const resolved = store.resolveUnmatchedPayment(first.id, 'seller-a', { status: 'dismissed', note: 'not a customer payment' });
    expect(resolved).toMatchObject({ status: 'dismissed', resolutionNote: 'not a customer payment' });
    expect(store.resolveUnmatchedPayment(first.id, 'seller-a', { status: 'refunded', refundTxHash: 'b'.repeat(64) })).toBeUndefined();
  });
});
