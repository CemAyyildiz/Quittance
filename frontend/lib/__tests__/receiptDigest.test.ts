import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, afterEach, vi } from 'vitest';
import {
  RECEIPT_DOMAIN,
  RECEIPT_VERSION,
  TESTNET_PASSPHRASE,
  PUBLIC_PASSPHRASE,
  buildCanonicalPreimage,
  computeReceiptDigest,
  getCanonicalDigestInputs,
} from '../receiptDigest';

interface SharedReceiptVector {
  name: string;
  txHash: string;
  ledger: number;
  seller: string;
  payer: string;
  amount: string;
  assetCode: string;
  assetIssuer: string | null;
  memo: string | null;
  invoiceId: string | null;
  digest: string;
}

const sharedVectors = JSON.parse(
  readFileSync(resolve(process.cwd(), '../testdata/shared-vectors.json'), 'utf8'),
) as { receipts: SharedReceiptVector[] };

describe('receiptDigest (Web Crypto canonical digest)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('matches the backend/Rust regression digest from backend/tests/anchor-proof.test.ts byte for byte', async () => {
    vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'TESTNET');

    const digest = await computeReceiptDigest({
      id: '11111111-1111-1111-1111-111111111111',
      paymentTxHash: 'ab'.repeat(32),
      ledger: 12345,
      sellerPublicKey: 'SellerA-PubKey-1234567890123456789012345678901234',
      payerPublicKey: 'PayerA-PubKey-123456789012345678901234567890123456',
      amount: 10,
      assetCode: 'XLM',
      memo: 'Invoice INV-001',
    });

    expect(digest).toBe('45d16a23e4b9492ccd2d36951094398064db488e804d2e975f0222c4fdde8e31');
  });

  it('matches every shared Rust/TypeScript receipt vector in testdata/shared-vectors.json', async () => {
    for (const vector of sharedVectors.receipts) {
      const digest = await computeReceiptDigest({
        id: vector.invoiceId,
        paymentTxHash: vector.txHash,
        ledger: vector.ledger,
        sellerPublicKey: vector.seller,
        payerPublicKey: vector.payer,
        amount: vector.amount,
        assetCode: vector.assetCode,
        assetIssuer: vector.assetIssuer,
        memo: vector.memo,
        networkPassphrase: TESTNET_PASSPHRASE,
      });

      expect(digest, vector.name).toBe(vector.digest);
    }
  });

  it('encodes the domain block and version prefix in big-endian before tagged fields', () => {
    const preimage = buildCanonicalPreimage({
      id: 'inv-1',
      paymentTxHash: 'ab'.repeat(32),
      ledger: 42,
      sellerPublicKey: 'GSELLER',
      payerPublicKey: 'GPAYER',
      amount: '1.5',
      assetCode: 'XLM',
      memo: 'MEMO-1',
      networkPassphrase: TESTNET_PASSPHRASE,
    });

    const view = new DataView(preimage.buffer, preimage.byteOffset, preimage.byteLength);
    const domainLen = view.getUint32(0, false);
    const domain = new TextDecoder().decode(preimage.slice(4, 4 + domainLen));
    const version = view.getUint32(4 + domainLen, false);

    expect(domain).toBe(RECEIPT_DOMAIN);
    expect(version).toBe(RECEIPT_VERSION);
  });

  it('changes the digest when network passphrase or any receipt field changes', async () => {
    const base = {
      id: '11111111-1111-1111-1111-111111111111',
      paymentTxHash: 'ab'.repeat(32),
      ledger: 12345,
      sellerPublicKey: 'GSELLER',
      payerPublicKey: 'GPAYER',
      amount: '10',
      assetCode: 'XLM',
      memo: 'INV-1',
    };

    const testnetDigest = await computeReceiptDigest({
      ...base,
      networkPassphrase: TESTNET_PASSPHRASE,
    });
    const publicDigest = await computeReceiptDigest({
      ...base,
      networkPassphrase: PUBLIC_PASSPHRASE,
    });
    const emptyMemoDigest = await computeReceiptDigest({
      ...base,
      memo: '',
      networkPassphrase: TESTNET_PASSPHRASE,
    });
    const absentMemoDigest = await computeReceiptDigest({
      ...base,
      memo: undefined,
      networkPassphrase: TESTNET_PASSPHRASE,
    });

    expect(testnetDigest).not.toBe(publicDigest);
    expect(emptyMemoDigest).not.toBe(absentMemoDigest);
  });

  it('ignores assetIssuer for native XLM and returns structured inputs for display', () => {
    const inputs = getCanonicalDigestInputs({
      id: 'inv-xlm',
      paymentTxHash: 'AB'.repeat(32),
      paymentLedger: 99,
      sellerPublicKey: 'GSELLER',
      payerPublicKey: 'GPAYER',
      amount: '25.5',
      assetCode: 'XLM',
      assetIssuer: 'GIGNORED',
      memo: 'INV-XLM',
      networkPassphrase: TESTNET_PASSPHRASE,
    });

    expect(inputs.txHash).toBe('ab'.repeat(32));
    expect(inputs.ledger).toBe(99);
    expect(inputs.amountStroops).toBe('255000000');
    expect(inputs.assetIssuer).toBeNull();
    expect(inputs.networkPassphrase).toBe(TESTNET_PASSPHRASE);
  });

  it('rejects invalid transaction hashes and invalid amounts', async () => {
    await expect(
      computeReceiptDigest({
        paymentTxHash: 'not-a-hash',
        sellerPublicKey: 'GSELLER',
        amount: 10,
        assetCode: 'XLM',
      }),
    ).rejects.toThrow('Invoice has no valid payment transaction hash');

    await expect(
      computeReceiptDigest({
        paymentTxHash: 'ab'.repeat(32),
        sellerPublicKey: 'GSELLER',
        amount: '1.12345678',
        assetCode: 'XLM',
      }),
    ).rejects.toThrow('at most 7 decimal places');
  });
});
