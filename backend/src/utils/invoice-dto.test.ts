import { describe, expect, it } from 'vitest';
import { computeProofDigest, toInvoiceDTO } from './invoice-dto';

const baseInvoice = {
  id: 'inv-1163',
  sellerPublicKey: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
  amount: 42.5,
  assetCode: 'XLM',
  memo: 'INV-1163',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  expiresAt: new Date('2026-12-02T10:00:00.000Z'),
};

describe('toInvoiceDTO proof digest visibility', () => {
  it('omits proofDigest and proofCanonical when the invoice is PENDING', () => {
    const dto = toInvoiceDTO({
      ...baseInvoice,
      status: 'PENDING',
      paymentTxHash: 'a'.repeat(64),
      payerPublicKey: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    });

    expect(dto.proofDigest).toBeUndefined();
    expect(dto.proofCanonical).toBeUndefined();
  });

  it('includes proofDigest matching computeProofDigest when the invoice is PAID', () => {
    const paidAt = new Date('2026-12-01T11:00:00.000Z');
    const paymentTxHash = 'b'.repeat(64);
    const payerPublicKey = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

    const dto = toInvoiceDTO(
      {
        ...baseInvoice,
        status: 'PAID',
        paymentTxHash,
        payerPublicKey,
        paidAt,
      },
      { network: 'TESTNET' },
    );

    const expectedDigest = computeProofDigest({
      network: 'TESTNET',
      invoiceId: baseInvoice.id,
      amount: baseInvoice.amount,
      assetCode: baseInvoice.assetCode,
      assetIssuer: '',
      memo: baseInvoice.memo,
      sellerPublicKey: baseInvoice.sellerPublicKey,
      payerPublicKey,
      paymentTxHash,
    });

    expect(dto.proofDigest).toBe(expectedDigest);
    expect(dto.proofCanonical).toBeDefined();
  });

  it('omits proofDigest and proofCanonical when the invoice is REFUNDED', () => {
    const dto = toInvoiceDTO({
      ...baseInvoice,
      status: 'REFUNDED',
      paymentTxHash: 'c'.repeat(64),
      payerPublicKey: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      paidAt: new Date('2026-12-01T11:00:00.000Z'),
      refundTxHash: 'd'.repeat(64),
      refundedAt: new Date('2026-12-01T12:00:00.000Z'),
    });

    expect(dto.proofDigest).toBeUndefined();
    expect(dto.proofCanonical).toBeUndefined();
  });
});
