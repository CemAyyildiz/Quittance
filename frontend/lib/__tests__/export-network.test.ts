import { describe, it, expect, afterEach } from 'vitest';
import { generateInvoicePDF, resolveProofNetworkLabel } from '../export';

const baseInvoice = {
  id: 'inv-1',
  amount: 25,
  assetCode: 'XLM',
  status: 'PAID',
  createdAt: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-08T00:00:00.000Z',
  paidAt: '2026-12-01T01:00:00.000Z',
  memo: 'INV1',
  sellerPublicKey: `G${'A'.repeat(55)}`,
  paymentTxHash: 'a'.repeat(64),
};

describe('Proof PDF Stellar network label (#1148)', () => {
  const originalEnv = process.env.NEXT_PUBLIC_STELLAR_NETWORK;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.NEXT_PUBLIC_STELLAR_NETWORK;
    } else {
      process.env.NEXT_PUBLIC_STELLAR_NETWORK = originalEnv;
    }
  });

  it('uses invoice.network TESTNET and never labels it Mainnet/Public', () => {
    process.env.NEXT_PUBLIC_STELLAR_NETWORK = 'PUBLIC';
    const html = generateInvoicePDF({ ...baseInvoice, network: 'TESTNET' });
    expect(html).toContain('<td>Network</td><td style="font-size: 11px;">Testnet</td>');
    expect(html).toContain('/explorer/testnet/tx/');
  });

  it('uses invoice.network PUBLIC as Mainnet', () => {
    process.env.NEXT_PUBLIC_STELLAR_NETWORK = 'TESTNET';
    const html = generateInvoicePDF({ ...baseInvoice, network: 'PUBLIC' });
    expect(html).toContain('<td>Network</td><td style="font-size: 11px;">Mainnet</td>');
    expect(html).toContain('/explorer/public/tx/');
  });

  it('defaults to Testnet when neither invoice.network nor env var is set', () => {
    delete process.env.NEXT_PUBLIC_STELLAR_NETWORK;
    expect(resolveProofNetworkLabel(undefined)).toBe('Testnet');
  });
});
