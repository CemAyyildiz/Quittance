import { describe, it, expect } from 'vitest';
import { generateInvoicePDF } from '../export';

const paidInvoiceFixture = {
  id: 'inv-line-items-1147',
  amount: 37,
  assetCode: 'XLM',
  memo: 'LINE-ITEMS-1147',
  status: 'PAID',
  paymentTxHash: 'a'.repeat(64),
  sellerPublicKey: 'G' + 'A'.repeat(55),
  payerPublicKey: 'G' + 'B'.repeat(55),
  createdAt: '2026-07-25T10:00:00.000Z',
  expiresAt: '2026-08-25T10:00:00.000Z',
  paidAt: '2026-07-26T10:00:00.000Z',
};

const multiLineFixture = {
  ...paidInvoiceFixture,
  lineItems: [
    { label: 'Design work', quantity: 2, unitPrice: 12.5 },
    { label: 'Hosting', quantity: 3, unitPrice: 4 },
  ],
};

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function lineItemRowCount(pdf: string): number {
  const section = pdf.match(/<div class="line-items-section">[\s\S]*?<\/div>/);
  if (!section) return 0;
  return (section[0].match(/<tr>/g) ?? []).length - 1;
}

describe('proof PDF line items (issue #1147)', () => {
  it('lists each label, quantity, unit price, and line total from a fixture', () => {
    const pdf = generateInvoicePDF(multiLineFixture as any);

    expect(pdf).toContain('Design work');
    expect(pdf).toContain('Hosting');
    expect(pdf).toContain('>2<');
    expect(pdf).toContain('>12.5<');
    expect(pdf).toContain('>25<');
    expect(pdf).toContain('>3<');
    expect(pdf).toContain('>4<');
    expect(pdf).toContain('>12<');
    expect(lineItemRowCount(pdf)).toBe(2);
  });

  it('keeps the sum of line totals equal to the invoice amount', () => {
    const lineTotalSum = multiLineFixture.lineItems.reduce(
      (sum, line) => sum + line.quantity * line.unitPrice,
      0,
    );
    const pdf = generateInvoicePDF(multiLineFixture as any);

    expect(lineTotalSum).toBe(multiLineFixture.amount);
    expect(pdf).toContain(String(multiLineFixture.amount));
    expect(pdf).toContain('>25<');
    expect(pdf).toContain('>12<');
  });

  it('shows the amount only when the invoice has no line items', () => {
    const pdf = generateInvoicePDF({
      ...paidInvoiceFixture,
      amount: 100.5,
      lineItems: undefined,
    } as any);

    expect(pdf).toContain('100.5');
    expect(pdf).not.toContain('Line Items');
    expect(pdf).not.toContain('class="line-items-table"');
  });

  it('shows the amount only for an empty line items list', () => {
    const pdf = generateInvoicePDF({
      ...paidInvoiceFixture,
      amount: 88,
      lineItems: [],
    } as any);

    expect(pdf).toContain('88');
    expect(pdf).not.toContain('Line Items');
    expect(pdf).not.toContain('class="line-items-table"');
  });

  it('lists a single line item once', () => {
    const pdf = generateInvoicePDF({
      ...paidInvoiceFixture,
      amount: 15,
      lineItems: [{ label: 'Solo consulting', quantity: 1, unitPrice: 15 }],
    } as any);

    expect(countOccurrences(pdf, 'Solo consulting')).toBe(1);
    expect(lineItemRowCount(pdf)).toBe(1);
  });

  it('does not render a missing label as blank rows of another invoice', () => {
    const firstPdf = generateInvoicePDF(multiLineFixture as any);
    const missingLabelPdf = generateInvoicePDF({
      ...paidInvoiceFixture,
      id: 'inv-missing-label-1147',
      amount: 8,
      lineItems: [{ quantity: 1, unitPrice: 8 }],
    } as any);

    expect(firstPdf).toContain('Design work');
    expect(missingLabelPdf).not.toContain('Design work');
    expect(missingLabelPdf).not.toContain('Hosting');
    expect(missingLabelPdf).toContain('>8<');
    expect(lineItemRowCount(missingLabelPdf)).toBe(1);
    expect(missingLabelPdf).not.toMatch(/<td>\s*<\/td>\s*<td>\s*<\/td>/);
  });
});
