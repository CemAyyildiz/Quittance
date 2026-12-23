import { describe, expect, it } from 'vitest';

import fixture from '../../../fixtures/receipt-digest.json';
import {
  buildReceiptDigestPreimage,
  computeReceiptDigestHex,
  RECEIPT_DIGEST_SCHEME,
  type ReceiptFields,
} from '../receipt-digest';

interface FixtureCase {
  name: string;
  fields: ReceiptFields;
  expectedHex: string;
}

const cases = fixture.cases as FixtureCase[];

describe('shared receipt-digest fixture (quittance-receipt-v1)', () => {
  it('names the quittance-receipt-v1 scheme', () => {
    expect(fixture.scheme).toBe(RECEIPT_DIGEST_SCHEME);
    expect(cases).toHaveLength(4);
  });

  it.each(cases.map((c) => [c.name, c] as const))(
    'reproduces the %s vector',
    async (_name, testCase) => {
      await expect(computeReceiptDigestHex(testCase.fields)).resolves.toBe(
        testCase.expectedHex,
      );
    },
  );

  it('upper-case payment hash gives the same digest as lower-case', async () => {
    const [first] = cases;
    await expect(
      computeReceiptDigestHex({
        ...first.fields,
        paymentTxHash: first.fields.paymentTxHash.toUpperCase(),
      }),
    ).resolves.toBe(first.expectedHex);
  });

  it('builds a preimage starting with the domain block and version', () => {
    const preimage = buildReceiptDigestPreimage(cases[0].fields);
    const domain = 'Quittance/ReceiptHash/v1/STELLAR';
    expect(Array.from(preimage.slice(0, 4))).toEqual([0, 0, 0, domain.length]);
    expect(new TextDecoder().decode(preimage.slice(4, 4 + domain.length))).toBe(domain);
    expect(Array.from(preimage.slice(4 + domain.length, 8 + domain.length))).toEqual([
      0, 0, 0, 1,
    ]);
  });
});

describe('receipt digest input rejection', () => {
  const [first] = cases;

  it('rejects a missing ledger instead of encoding 0', async () => {
    await expect(
      computeReceiptDigestHex({ ...first.fields, ledger: 0 }),
    ).rejects.toThrow(/ledger/);
  });

  it('rejects a missing payer instead of encoding an empty string', async () => {
    await expect(
      computeReceiptDigestHex({ ...first.fields, payerPublicKey: '' }),
    ).rejects.toThrow(/payer/);
  });

  it('rejects a credit asset without an issuer', async () => {
    await expect(
      computeReceiptDigestHex({ ...first.fields, assetCode: 'USDC', assetIssuer: null }),
    ).rejects.toThrow(/issuer/);
  });

  it('rejects a simulated payment hash', async () => {
    await expect(
      computeReceiptDigestHex({ ...first.fields, paymentTxHash: 'MOCK_TX_ABC123' }),
    ).rejects.toThrow(/valid payment transaction hash/);
  });
});
