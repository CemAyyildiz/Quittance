import { beforeEach, describe, expect, it } from 'vitest';
import { createInvoiceSchema, parseAmount } from '../src/utils/validation';
import { toInvoiceDTO } from '../src/utils/invoice-dto';
import { computeCanonicalDigest } from '../src/utils/canonical-proof';
import memoryStorage from '../src/storage/memory-storage';
import { normalizeStroops } from '../src/utils/amount-compare';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

describe('amount stroops round trip (issue #1213)', () => {
  beforeEach(() => {
    memoryStorage.clear();
  });

  it('accepts decimal strings and exact JSON numbers and stores bigint stroops', () => {
    const fromString = createInvoiceSchema.parse({
      sellerPublicKey: SELLER,
      amount: '12.3456789',
      lineItems: [{ label: 'Work', quantity: 1, unitPrice: '12.3456789' }],
    });
    expect(fromString.amount).toBe(123_456_789n);
    expect(fromString.lineItems![0].unitPrice).toBe(123_456_789n);

    const fromNumber = createInvoiceSchema.parse({
      sellerPublicKey: SELLER,
      amount: 1.0000001,
    });
    expect(fromNumber.amount).toBe(10_000_001n);
    expect(parseAmount('0.0000001')?.stroops).toBe(1n);
  });

  it('rejects numbers that are not an exact whole number of stroops', () => {
    const result = createInvoiceSchema.safeParse({
      sellerPublicKey: SELLER,
      amount: 1.12345678,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.path.includes('amount'))).toBe(true);
    }
  });

  it('enforces exact line-item equality in stroops', () => {
    const exact = createInvoiceSchema.safeParse({
      sellerPublicKey: SELLER,
      amount: '0.9999999',
      lineItems: [{ label: 'Three thirds', quantity: 3, unitPrice: '0.3333333' }],
    });
    expect(exact.success).toBe(true);

    const offByOneStroop = createInvoiceSchema.safeParse({
      sellerPublicKey: SELLER,
      amount: '1.0000000',
      lineItems: [{ label: 'Three thirds', quantity: 3, unitPrice: '0.3333333' }],
    });
    expect(offByOneStroop.success).toBe(false);
  });

  it('keeps large int64 stroop amounts exact through storage, DTO and proof', () => {
    const amount = 9_223_372_036_854_775_807n; // int64 max stroops
    const invoice = memoryStorage.createInvoice({
      sellerPublicKey: SELLER,
      amount,
      assetCode: 'XLM',
      memo: 'MAX-1',
    });
    expect(invoice.amount).toBe(amount);

    const dto = toInvoiceDTO(invoice);
    expect(dto.amount).toBe('922337203685.4775807');
    expect(dto.amountStroops).toBe(amount.toString());
    expect(dto.amountNumeric).toBe(Number('922337203685.4775807'));

    const paid = memoryStorage.markAsPaid(invoice.id, 'a'.repeat(64), PAYER, { ledger: 42 });
    expect(paid?.amount).toBe(amount);
    expect(toInvoiceDTO(paid!).amount).toBe('922337203685.4775807');

    const digestFromBigInt = computeCanonicalDigest({
      id: paid!.id,
      paymentTxHash: paid!.paymentTxHash,
      ledger: paid!.ledger,
      sellerPublicKey: paid!.sellerPublicKey,
      payerPublicKey: paid!.payerPublicKey,
      amount: paid!.amount,
      assetCode: paid!.assetCode,
      memo: paid!.memo,
    });
    const digestFromDecimalString = computeCanonicalDigest({
      id: paid!.id,
      paymentTxHash: paid!.paymentTxHash,
      ledger: paid!.ledger,
      sellerPublicKey: paid!.sellerPublicKey,
      payerPublicKey: paid!.payerPublicKey,
      amount: '922337203685.4775807',
      assetCode: paid!.assetCode,
      memo: paid!.memo,
    });
    expect(digestFromBigInt).toBe(digestFromDecimalString);
  });

  it('normalises legacy numeric/string values only at the boundary', () => {
    expect(normalizeStroops(1.5)).toBe(15_000_000n);
    expect(normalizeStroops('1.5')).toBe(15_000_000n);
    expect(normalizeStroops(15_000_000n)).toBe(15_000_000n);
  });
});
