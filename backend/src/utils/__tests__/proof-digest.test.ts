import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, it, expect } from 'vitest';
import {
  buildReceiptDigest,
  computeCanonicalDigest,
  computeReceiptDigestHex,
  RECEIPT_DIGEST_SCHEME,
  ReceiptDigestError,
  type ReceiptFields,
} from '../canonical-proof';
import {
  buildProofCanonicalString,
  computeProofDigest,
  toInvoiceDTO,
  type ProofDigestFields,
} from '../invoice-dto';

const FIXTURE: ProofDigestFields = {
  network: 'TESTNET',
  invoiceId: 'inv-fixture-001',
  amount: 25.5,
  assetCode: 'XLM',
  assetIssuer: '',
  memo: 'MEMO-001',
  sellerPublicKey: 'GSELLERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  payerPublicKey: 'GPAYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  paymentTxHash:
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
};

/** Locked vector: SHA-256 of the fixture canonical string. */
const FIXTURE_DIGEST =
  '7558a488f15bdc61e6bab73d70aa8fa785ddb794d7001a424a72858ae5551dd0';

/** Locked vector after changing only the payer public key. */
const CHANGED_PAYER_DIGEST =
  'fe9d774456013ca7d6603d2589a0e7bf698fc89fad69d3a1e48e90e18bc58eb7';

describe('deprecated legacy proof digest', () => {
  it('locks the digest for the fixture canonical string', () => {
    const canonical = buildProofCanonicalString(FIXTURE);
    expect(canonical).toBe(
      [
        'TESTNET',
        'inv-fixture-001',
        '25.5',
        'XLM',
        '',
        'MEMO-001',
        'GSELLERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
        'GPAYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ].join('\n'),
    );

    const digest = computeProofDigest(FIXTURE);
    expect(digest).toBe(FIXTURE_DIGEST);
    expect(
      createHash('sha256').update(canonical, 'utf8').digest('hex'),
    ).toBe(FIXTURE_DIGEST);
  });

  it('locks a different digest when only the payer changes', () => {
    const changed: ProofDigestFields = {
      ...FIXTURE,
      payerPublicKey: 'GOTHERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    };
    expect(computeProofDigest(changed)).toBe(CHANGED_PAYER_DIGEST);
    expect(computeProofDigest(changed)).not.toBe(FIXTURE_DIGEST);
  });

  it('produces a different digest when only the transaction hash changes', () => {
    const changed: ProofDigestFields = {
      ...FIXTURE,
      paymentTxHash:
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    };
    expect(computeProofDigest(changed)).not.toBe(FIXTURE_DIGEST);
  });

  it('is stable for identical inputs', () => {
    expect(computeProofDigest(FIXTURE)).toBe(computeProofDigest({ ...FIXTURE }));
  });

  it('uses an empty issuer string for XLM, never the word null', () => {
    const withEmpty = buildProofCanonicalString(FIXTURE);
    expect(withEmpty.split('\n')[4]).toBe('');
    expect(withEmpty).not.toContain('null');

    const fromMissing = buildProofCanonicalString({
      ...FIXTURE,
      assetIssuer: '',
    });
    expect(fromMissing).toBe(withEmpty);
  });
});

describe('toInvoiceDTO receipt digest fields', () => {
  function makePaid(overrides: Record<string, unknown> = {}) {
    return {
      id: FIXTURE.invoiceId,
      sellerPublicKey: FIXTURE.sellerPublicKey,
      amount: FIXTURE.amount as number,
      assetCode: FIXTURE.assetCode,
      assetIssuer: undefined,
      memo: FIXTURE.memo,
      status: 'PAID' as const,
      paymentTxHash: FIXTURE.paymentTxHash,
      payerPublicKey: FIXTURE.payerPublicKey,
      ledger: 12345,
      createdAt: new Date('2026-07-28T10:00:00Z'),
      paidAt: new Date('2026-07-28T11:00:00Z'),
      expiresAt: new Date('2026-08-04T10:00:00Z'),
      ...overrides,
    };
  }

  it('publishes the unified receiptDigest plus deprecated legacy digest when paid', () => {
    const invoice = makePaid();
    const dto = toInvoiceDTO(invoice, { network: 'TESTNET' });
    expect(dto).not.toHaveProperty('proofDigest');
    expect(dto.deprecatedLegacyProofDigest).toBe(FIXTURE_DIGEST);
    expect(dto.deprecatedLegacyProofCanonical).toBe(buildProofCanonicalString(FIXTURE));
    expect(dto.receiptDigest?.scheme).toBe('quittance-receipt-v1');
    // Same value the anchor routes compute for this invoice.
    expect(dto.receiptDigest?.hex).toBe(computeCanonicalDigest(invoice));
    expect(dto.receiptDigest?.hex).not.toBe(FIXTURE_DIGEST);
    expect(dto.receiptFields).toEqual({
      networkPassphrase: 'Test SDF Network ; September 2015',
      paymentTxHash: FIXTURE.paymentTxHash,
      ledger: 12345,
      sellerPublicKey: FIXTURE.sellerPublicKey,
      sellerIsBaseAccountForMuxedAddress: false,
      payerPublicKey: FIXTURE.payerPublicKey,
      amountStroops: '255000000',
      assetCode: 'XLM',
      assetIssuer: null,
      memo: FIXTURE.memo,
      invoiceId: FIXTURE.invoiceId,
    });
    // A client can recompute the digest from receiptFields alone.
    expect(computeReceiptDigestHex(dto.receiptFields!)).toBe(dto.receiptDigest?.hex);
  });

  it('omits digest fields on unpaid invoices', () => {
    const dto = toInvoiceDTO(
      makePaid({
        status: 'PENDING',
        paymentTxHash: undefined,
        payerPublicKey: undefined,
        paidAt: undefined,
      }),
      { network: 'TESTNET' },
    );
    expect(dto.receiptDigest).toBeUndefined();
    expect(dto.receiptFields).toBeUndefined();
    expect(dto.deprecatedLegacyProofDigest).toBeUndefined();
    expect(dto.deprecatedLegacyProofCanonical).toBeUndefined();
  });

  it('publishes no digest for a simulated payment (no valid payment hash)', () => {
    const dto = toInvoiceDTO(
      makePaid({ paymentTxHash: 'MOCK_TX_ABC123', ledger: 1 }),
      { network: 'TESTNET' },
    );
    expect(dto.receiptDigest).toBeUndefined();
    expect(dto.receiptFields).toBeUndefined();
    expect(dto.deprecatedLegacyProofDigest).toBeUndefined();
  });

  it('omits the unified digest when the ledger is missing instead of encoding 0', () => {
    const dto = toInvoiceDTO(makePaid({ ledger: undefined }), { network: 'TESTNET' });
    expect(dto.receiptDigest).toBeUndefined();
    expect(dto.receiptFields).toBeUndefined();
    // The deprecated legacy digest remains for one release.
    expect(dto.deprecatedLegacyProofDigest).toBe(FIXTURE_DIGEST);
  });

  it('uses the base account for a muxed seller and says so in receiptFields', () => {
    const dto = toInvoiceDTO(
      makePaid({ sellerMuxedAddress: 'MSELLERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX' }),
      { network: 'TESTNET' },
    );
    expect(dto.receiptFields?.sellerPublicKey).toBe(FIXTURE.sellerPublicKey);
    expect(dto.receiptFields?.sellerIsBaseAccountForMuxedAddress).toBe(true);
  });

  it('describes the settling payment and lists all payments for multi-payment invoices', () => {
    const payments = [
      {
        txHash: 'c'.repeat(64),
        amount: '10',
        payerPublicKey: 'GFIRSTPAYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
        ledger: 100,
        paidAt: new Date('2026-07-28T10:30:00Z'),
      },
      {
        txHash: FIXTURE.paymentTxHash,
        amount: '15.5',
        payerPublicKey: FIXTURE.payerPublicKey,
        ledger: 12345,
        paidAt: new Date('2026-07-28T11:00:00Z'),
      },
    ];
    const dto = toInvoiceDTO(
      makePaid({ payments, receivedAmount: '25.5' }),
      { network: 'TESTNET' },
    );
    expect(dto.payments).toHaveLength(2);
    expect(dto.receiptFields?.paymentTxHash).toBe(FIXTURE.paymentTxHash);
    expect(dto.receiptFields?.ledger).toBe(12345);
    expect(dto.receiptFields?.payerPublicKey).toBe(FIXTURE.payerPublicKey);
  });

  it('produces the same digest for an upper-case transaction hash', () => {
    const lower = toInvoiceDTO(makePaid(), { network: 'TESTNET' });
    const upper = toInvoiceDTO(
      makePaid({ paymentTxHash: FIXTURE.paymentTxHash.toUpperCase() }),
      { network: 'TESTNET' },
    );
    expect(upper.receiptDigest?.hex).toBe(lower.receiptDigest?.hex);
    expect(upper.receiptFields?.paymentTxHash).toBe(FIXTURE.paymentTxHash);
  });
});

describe('computeCanonicalDigest input rejection', () => {
  const paid = {
    id: FIXTURE.invoiceId,
    sellerPublicKey: FIXTURE.sellerPublicKey,
    amount: FIXTURE.amount as number,
    assetCode: FIXTURE.assetCode,
    memo: FIXTURE.memo,
    paymentTxHash: FIXTURE.paymentTxHash,
    payerPublicKey: FIXTURE.payerPublicKey,
    ledger: 12345,
  };

  it('rejects a missing ledger instead of encoding 0', () => {
    expect(() => computeCanonicalDigest({ ...paid, ledger: undefined })).toThrowError(
      expect.objectContaining({ code: 'MISSING_LEDGER' }),
    );
    expect(() => computeCanonicalDigest({ ...paid, ledger: 0 })).toThrow(ReceiptDigestError);
  });

  it('rejects a missing payer instead of encoding an empty string', () => {
    expect(() => computeCanonicalDigest({ ...paid, payerPublicKey: undefined })).toThrowError(
      expect.objectContaining({ code: 'MISSING_PAYER' }),
    );
    expect(() => computeCanonicalDigest({ ...paid, payerPublicKey: '' })).toThrow(ReceiptDigestError);
  });

  it('rejects a credit asset without an issuer', () => {
    expect(() =>
      computeCanonicalDigest({ ...paid, assetCode: 'USDC', assetIssuer: undefined }),
    ).toThrowError(expect.objectContaining({ code: 'MISSING_ASSET_ISSUER' }));
    expect(
      computeCanonicalDigest({ ...paid, assetCode: 'USDC', assetIssuer: 'GISSUER' }),
    ).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a simulated payment hash', () => {
    expect(() => computeCanonicalDigest({ ...paid, paymentTxHash: 'MOCK_TX_ABC123' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_PAYMENT_TX_HASH' }),
    );
  });

  it('buildReceiptDigest names the scheme', () => {
    const { digest, fields } = buildReceiptDigest(paid);
    expect(digest.scheme).toBe(RECEIPT_DIGEST_SCHEME);
    expect(digest.hex).toBe(computeCanonicalDigest(paid));
    expect(fields.amountStroops).toBe('255000000');
  });
});

describe('shared receipt-digest fixture', () => {
  const fixture = JSON.parse(
    readFileSync(join(__dirname, '../../../../fixtures/receipt-digest.json'), 'utf8'),
  ) as {
    scheme: string;
    cases: Array<{ name: string; fields: ReceiptFields; expectedHex: string }>;
  };

  it('names the quittance-receipt-v1 scheme', () => {
    expect(fixture.scheme).toBe(RECEIPT_DIGEST_SCHEME);
    expect(fixture.cases).toHaveLength(4);
  });

  it.each(fixture.cases.map((c) => [c.name, c] as const))(
    'reproduces the %s vector',
    (_name, testCase) => {
      expect(computeReceiptDigestHex(testCase.fields)).toBe(testCase.expectedHex);
    },
  );

  it('upper-case payment hash in a fixture case gives the same digest', () => {
    const [first] = fixture.cases;
    expect(
      computeReceiptDigestHex({
        ...first.fields,
        paymentTxHash: first.fields.paymentTxHash.toUpperCase(),
      }),
    ).toBe(first.expectedHex);
  });
});
