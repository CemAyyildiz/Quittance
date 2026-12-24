import { describe, it, expect } from 'vitest';
import {
  escapePrintHtml,
  generateInvoiceCSV,
  generatePaidInvoiceCSV,
  getStellarExpertTransactionUrl,
} from './export';

describe('escapePrintHtml', () => {
  it('escapes HTML-significant characters', () => {
    expect(escapePrintHtml(`<tag data-value="'&">`)).toBe(
      '&lt;tag data-value=&quot;&#39;&amp;&quot;&gt;',
    );
  });
});

describe('getStellarExpertTransactionUrl', () => {
  it('accepts only canonical 64-char hex hashes', () => {
    const hash = 'A1'.repeat(32);
    expect(getStellarExpertTransactionUrl(hash, 'Mainnet')).toBe(
      `https://stellar.expert/explorer/public/tx/${hash}`,
    );
    expect(getStellarExpertTransactionUrl(` ${hash} `, 'Testnet')).toBe(
      `https://stellar.expert/explorer/testnet/tx/${hash}`,
    );
    expect(getStellarExpertTransactionUrl(`${hash}" onclick="alert(1)`, 'Mainnet')).toBeUndefined();
    expect(getStellarExpertTransactionUrl('javascript:alert(1)', 'Mainnet')).toBeUndefined();
  });

  it('rejects undefined, empty, and short hashes for Mainnet', () => {
    expect(getStellarExpertTransactionUrl(undefined, 'Mainnet')).toBeUndefined();
    expect(getStellarExpertTransactionUrl('', 'Mainnet')).toBeUndefined();
    expect(getStellarExpertTransactionUrl('a'.repeat(63), 'Mainnet')).toBeUndefined();
  });
});

describe('generateInvoiceCSV', () => {
  it('includes expanded proof columns and escapes commas via csvRow', () => {
    const csv = generateInvoiceCSV([
      {
        id: 'inv-1',
        amount: 10,
        assetCode: 'XLM',
        status: 'PAID',
        createdAt: '2026-07-25T10:00:00.000Z',
        expiresAt: '2026-08-25T10:00:00.000Z',
        paidAt: '2026-07-26T10:00:00.000Z',
        memo: 'memo-1',
        sellerPublicKey: 'G' + 'A'.repeat(55),
        sellerName: 'Seller, Inc',
        customerName: 'Client',
        description: 'Design work',
        paymentTxHash: 'a'.repeat(64),
      },
    ]);
    expect(csv.split('\n')[0]).toContain('Seller Name');
    expect(csv.split('\n')[0]).toContain('Customer Name');
    expect(csv).toContain('"Seller, Inc"');
    expect(csv).toContain('Design work');
  });
});

describe('paid invoice CSV customer email opt-in', () => {
  const seller = 'GSELLER' + 'A'.repeat(49);
  const fixture = [
    {
      id: 'inv-own',
      invoiceNumber: 'INV-1',
      amount: 25,
      assetCode: 'XLM',
      status: 'PAID',
      createdAt: '2026-07-01T10:00:00.000Z',
      paidAt: '2026-07-02T10:00:00.000Z',
      expiresAt: '2026-08-01T10:00:00.000Z',
      memo: 'own-memo',
      sellerPublicKey: seller,
      payerPublicKey: 'GPAYER',
      paymentTxHash: 'a'.repeat(64),
      customerEmail: 'client@example.com',
    },
    {
      id: 'inv-blank',
      invoiceNumber: 'INV-2',
      amount: 10,
      assetCode: 'XLM',
      status: 'PAID',
      createdAt: '2026-07-03T10:00:00.000Z',
      paidAt: '2026-07-04T10:00:00.000Z',
      expiresAt: '2026-08-03T10:00:00.000Z',
      memo: 'blank-memo',
      sellerPublicKey: seller,
      payerPublicKey: 'GPAYER2',
      paymentTxHash: 'b'.repeat(64),
    },
    {
      id: 'inv-other',
      invoiceNumber: 'INV-3',
      amount: 99,
      assetCode: 'XLM',
      status: 'PAID',
      createdAt: '2026-07-05T10:00:00.000Z',
      paidAt: '2026-07-06T10:00:00.000Z',
      expiresAt: '2026-08-05T10:00:00.000Z',
      memo: 'other-memo',
      sellerPublicKey: 'GOTHER' + 'B'.repeat(49),
      payerPublicKey: 'GPAYER3',
      paymentTxHash: 'c'.repeat(64),
      customerEmail: 'other-seller@example.com',
    },
  ];

  it('omits customer emails by default, includes them only when opted in, and does not mutate invoices', () => {
    const snapshot = fixture.map((invoice) => ({ ...invoice }));

    const defaultCsv = generatePaidInvoiceCSV(fixture, seller);
    expect(defaultCsv.split('\n')[0]).toContain('Customer Email');
    expect(defaultCsv).toContain('inv-own');
    expect(defaultCsv).toContain('inv-blank');
    expect(defaultCsv).not.toContain('client@example.com');
    expect(defaultCsv).not.toContain('inv-other');
    expect(defaultCsv).not.toContain('other-seller@example.com');

    const optedInCsv = generatePaidInvoiceCSV(fixture, seller, true);
    const optedInRows = optedInCsv.split('\n');
    expect(optedInRows.some((row) => row.includes('inv-own') && row.includes('client@example.com'))).toBe(true);
    expect(optedInRows.some((row) => row.includes('inv-blank'))).toBe(true);
    expect(optedInCsv).not.toContain('inv-other');
    expect(optedInCsv).not.toContain('other-seller@example.com');
    const blankRow = optedInRows.find((row) => row.includes('inv-blank'));
    expect(blankRow?.endsWith(',')).toBe(true);

    expect(fixture).toEqual(snapshot);
  });
});
