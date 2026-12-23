/**
 * End-to-end stroop roundtrip tests (issue #1213):
 * - Create, read, verify, and partial payments with exact integer stroops
 * - Boundary amounts: 1 stroop (0.0000001 / 1e-7), 0.1 + 0.2 line items,
 *   above 2^53 stroops, and the signed 64-bit stroop ceiling (MAX_STROOPS)
 * - Canonical digest and proofDigest stability after migration from numeric to bigint stroops
 * - Pre-change numeric backup import and JSON serialisation safety for bigint values
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import {
  MAX_STROOPS,
  stroopsToDecimal,
} from '../src/utils/amount-compare';
import { computeCanonicalDigest } from '../src/utils/canonical-proof';
import {
  buildProofCanonicalString,
  computeProofDigest,
  toInvoiceDTO,
} from '../src/utils/invoice-dto';
import { buildInvoicePaidPayload } from '../src/services/webhook.service';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

const getTransaction = vi.fn();

vi.mock('../src/services/stellar.service', () => ({
  default: {
    getTransaction: (hash: string) => getTransaction(hash),
  },
}));

const { default: app } = await import('../src/server-mvp');
const { default: storage } = await import('../src/storage/memory-storage');

let server: Server;
let baseUrl: string;

function horizonReceipt(memo: string, amount: string, ledger = 500) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  return {
    transaction: {
      successful: true,
      memo,
      memo_type: 'text',
      ledger_sequence: ledger,
      source_account: PAYER,
      created_at: new Date().toISOString(),
      preconditions: { timebounds: { max_time: String(nowSeconds + 3600) } },
    },
    operations: [
      {
        type: 'payment',
        to: SELLER,
        from: PAYER,
        amount,
        asset_type: 'native',
      },
    ],
  };
}

async function apiCall(method: 'GET' | 'POST', path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: (await response.json()) as any };
}

beforeEach(async () => {
  storage.clear();
  getTransaction.mockReset();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('amount stroops roundtrip', () => {
  it('roundtrips minimum 1 stroop (1e-7) through create, storage, read, and verify', async () => {
    const created = await apiCall('POST', '/api/invoices', {
      amount: 1e-7,
      sellerPublicKey: SELLER,
      memo: 'STROOP-MIN-1',
    });

    expect(created.status).toBe(201);
    const createdInvoice = created.body.data.invoice;
    expect(createdInvoice.amount).toBe('0.0000001');
    expect(createdInvoice.amountStroops).toBe('1');
    expect(createdInvoice.amountNumber).toBe(0.0000001);

    const stored = storage.getInvoiceById(createdInvoice.id)!;
    expect(typeof stored.amount).toBe('bigint');
    expect(stored.amount).toBe(1n);
    expect(stored.receivedAmount).toBe(0n);

    const fetched = await apiCall('GET', `/api/invoices/${createdInvoice.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.data.amount).toBe('0.0000001');
    expect(fetched.body.data.amountStroops).toBe('1');
    expect(fetched.body.data.remainingAmount).toBe('0.0000001');
    expect(fetched.body.data.remainingAmountStroops).toBe('1');

    const txHash = 'a'.repeat(64);
    getTransaction.mockResolvedValueOnce(horizonReceipt('STROOP-MIN-1', '0.0000001'));
    const verified = await apiCall('POST', `/api/invoices/${createdInvoice.id}/verify`, {
      txHash,
    });
    expect(verified.status).toBe(200);
    expect(verified.body.data.status).toBe('PAID');
    expect(verified.body.data.receivedAmount).toBe('0.0000001');
    expect(verified.body.data.receivedAmountStroops).toBe('1');
    expect(verified.body.data.remainingAmount).toBe('0.0000000');
    expect(verified.body.data.remainingAmountStroops).toBe('0');
    expect(verified.body.data.proofCanonical).toContain('\n0.0000001\n');
    expect(verified.body.data.proofCanonical).not.toContain('1e-7');
  });

  it('roundtrips the signed 64-bit stroop ceiling (MAX_STROOPS) with partial payments and no float loss', async () => {
    const maxDecimal = stroopsToDecimal(MAX_STROOPS); // '922337203685.4775807'
    expect(maxDecimal).toBe('922337203685.4775807');

    // Above MAX_STROOPS must be rejected with 400.
    const tooLarge = await apiCall('POST', '/api/invoices', {
      amount: '922337203685.4775808',
      sellerPublicKey: SELLER,
      memo: 'STROOP-OVER',
    });
    expect(tooLarge.status).toBe(400);

    // At MAX_STROOPS succeeds via decimal string.
    const created = await apiCall('POST', '/api/invoices', {
      amount: maxDecimal,
      sellerPublicKey: SELLER,
      memo: 'STROOP-MAX-1',
    });
    expect(created.status).toBe(201);
    const inv = created.body.data.invoice;
    expect(inv.amount).toBe('922337203685.4775807');
    expect(inv.amountStroops).toBe('9223372036854775807');

    const stored = storage.getInvoiceById(inv.id)!;
    expect(stored.amount).toBe(MAX_STROOPS);

    // Pay MAX_STROOPS - 1 stroop first, then the final 1 stroop.
    const firstPart = stroopsToDecimal(MAX_STROOPS - 1n); // '922337203685.4775806'
    getTransaction
      .mockResolvedValueOnce(horizonReceipt('STROOP-MAX-1', firstPart, 900))
      .mockResolvedValueOnce(horizonReceipt('STROOP-MAX-1', '0.0000001', 901));

    const firstVerify = await apiCall('POST', `/api/invoices/${inv.id}/verify`, {
      txHash: '1'.repeat(64),
    });
    expect(firstVerify.status).toBe(200);
    expect(firstVerify.body.data.status).toBe('PENDING');
    expect(firstVerify.body.data.receivedAmount).toBe('922337203685.4775806');
    expect(firstVerify.body.data.receivedAmountStroops).toBe('9223372036854775806');
    expect(firstVerify.body.data.remainingAmount).toBe('0.0000001');
    expect(firstVerify.body.data.remainingAmountStroops).toBe('1');

    const secondVerify = await apiCall('POST', `/api/invoices/${inv.id}/verify`, {
      txHash: '2'.repeat(64),
    });
    expect(secondVerify.status).toBe(200);
    expect(secondVerify.body.data.status).toBe('PAID');
    expect(secondVerify.body.data.receivedAmount).toBe('922337203685.4775807');
    expect(secondVerify.body.data.receivedAmountStroops).toBe('9223372036854775807');
    expect(secondVerify.body.data.remainingAmount).toBe('0.0000000');
    expect(secondVerify.body.data.remainingAmountStroops).toBe('0');

    // Stored payments hold exact bigint stroops.
    const finalStored = storage.getInvoiceById(inv.id)!;
    expect(finalStored.receivedAmount).toBe(MAX_STROOPS);
    expect(finalStored.payments.map((p) => p.amount)).toEqual([MAX_STROOPS - 1n, 1n]);

    // Webhook payload carries exact decimal string and stroop string.
    expect(buildInvoicePaidPayload(finalStored)).toMatchObject({
      invoiceId: inv.id,
      amount: '922337203685.4775807',
      amountStroops: '9223372036854775807',
    });
  });

  it('rejects 0.1 + 0.2 float drift while accepting exact string line items summing to 0.3', async () => {
    const drifted = await apiCall('POST', '/api/invoices', {
      amount: 0.1 + 0.2,
      sellerPublicKey: SELLER,
      memo: 'DRIFT-FAIL',
    });
    expect(drifted.status).toBe(400);

    const exact = await apiCall('POST', '/api/invoices', {
      amount: '0.3',
      lineItems: [
        { label: 'Part 1', quantity: 1, unitPrice: '0.1' },
        { label: 'Part 2', quantity: 1, unitPrice: '0.2' },
      ],
      sellerPublicKey: SELLER,
      memo: 'EXACT-03',
    });
    expect(exact.status).toBe(201);
    expect(exact.body.data.invoice.amount).toBe('0.3000000');
    expect(exact.body.data.invoice.amountStroops).toBe('3000000');
    expect(exact.body.data.invoice.lineItems).toEqual([
      { label: 'Part 1', quantity: 1, unitPrice: '0.1000000', unitPriceStroops: '1000000' },
      { label: 'Part 2', quantity: 1, unitPrice: '0.2000000', unitPriceStroops: '2000000' },
    ]);

    const stored = storage.getInvoiceById(exact.body.data.invoice.id)!;
    expect(stored.amount).toBe(3_000_000n);
    expect(stored.lineItems?.map((li) => li.unitPrice)).toEqual([1_000_000n, 2_000_000n]);
  });

  it('preserves exact canonical digest and proofDigest for a pre-migration paid invoice fixture', () => {
    // Locked Rust contract regression fixture (10 XLM = 100_000_000 stroops).
    const txHash = 'ab'.repeat(32);
    const preMigrationAnchorInvoice = {
      id: '11111111-1111-1111-1111-111111111111',
      sellerPublicKey: 'SellerA-PubKey-1234567890123456789012345678901234',
      payerPublicKey: 'PayerA-PubKey-123456789012345678901234567890123456',
      paymentTxHash: txHash,
      ledger: 12345,
      amount: 10,
      assetCode: 'XLM',
      memo: 'Invoice INV-001',
    };
    const postMigrationAnchorInvoice = {
      ...preMigrationAnchorInvoice,
      amount: 100_000_000n,
    };

    const expectedAnchorDigest =
      '45d16a23e4b9492ccd2d36951094398064db488e804d2e975f0222c4fdde8e31';
    expect(computeCanonicalDigest(preMigrationAnchorInvoice)).toBe(expectedAnchorDigest);
    expect(computeCanonicalDigest(postMigrationAnchorInvoice)).toBe(expectedAnchorDigest);

    // Locked DTO proofDigest fixture (25.5 XLM = 255_000_000 stroops).
    const expectedProofDigest =
      '7558a488f15bdc61e6bab73d70aa8fa785ddb794d7001a424a72858ae5551dd0';
    const paidDto = toInvoiceDTO(
      {
        id: 'inv-fixture-001',
        sellerPublicKey: 'GSELLERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
        amount: 255_000_000n,
        assetCode: 'XLM',
        memo: 'MEMO-001',
        status: 'PAID',
        paymentTxHash: 'a'.repeat(64),
        payerPublicKey: 'GPAYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
        createdAt: new Date('2026-07-28T10:00:00Z'),
        paidAt: new Date('2026-07-28T11:00:00Z'),
        expiresAt: new Date('2026-08-04T10:00:00Z'),
      },
      { network: 'TESTNET' },
    );

    expect(paidDto.proofDigest).toBe(expectedProofDigest);
    expect(
      computeProofDigest({
        network: 'TESTNET',
        invoiceId: 'inv-fixture-001',
        amountStroops: 255_000_000n,
        assetCode: 'XLM',
        assetIssuer: '',
        memo: 'MEMO-001',
        sellerPublicKey: 'GSELLERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
        payerPublicKey: 'GPAYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
        paymentTxHash: 'a'.repeat(64),
      }),
    ).toBe(expectedProofDigest);
    expect(
      buildProofCanonicalString({
        network: 'TESTNET',
        invoiceId: 'inv-fixture-001',
        amountStroops: 255_000_000n,
        assetCode: 'XLM',
        assetIssuer: '',
        memo: 'MEMO-001',
        sellerPublicKey: 'GSELLERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
        payerPublicKey: 'GPAYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
        paymentTxHash: 'a'.repeat(64),
      }).split('\n')[2],
    ).toBe('25.5');
  });

  it('imports legacy numeric backups and re-exports without throwing on bigint JSON serialisation', async () => {
    const legacyBackup = [
      {
        id: 'legacy-numeric-1',
        sellerPublicKey: SELLER,
        amount: 42.125,
        lineItems: [{ label: 'Audit', quantity: 1, unitPrice: 42.125 }],
        assetCode: 'XLM',
        memo: 'LEGACY-001',
        status: 'PAID',
        paymentTxHash: 'c'.repeat(64),
        payerPublicKey: PAYER,
        ledger: 420,
        payments: [
          {
            txHash: 'c'.repeat(64),
            amount: '42.125',
            payerPublicKey: PAYER,
            ledger: 420,
            paidAt: '2026-11-20T11:00:00.000Z',
          },
        ],
        receivedAmount: '42.125',
        createdAt: '2026-11-20T10:00:00.000Z',
        paidAt: '2026-11-20T11:00:00.000Z',
        expiresAt: '2026-11-27T10:00:00.000Z',
        originalExpiresAt: '2026-11-27T10:00:00.000Z',
        expiryExtended: false,
      },
    ];

    const imported = await apiCall(
      'POST',
      `/api/invoices/import?sellerPublicKey=${SELLER}`,
      legacyBackup,
    );
    expect(imported.status).toBe(200);
    expect(imported.body.data).toEqual({ imported: 1, skippedIds: [] });

    const stored = storage.getInvoiceById('legacy-numeric-1')!;
    expect(stored.amount).toBe(421_250_000n);
    expect(stored.receivedAmount).toBe(421_250_000n);
    expect(stored.lineItems?.[0].unitPrice).toBe(421_250_000n);
    expect(stored.payments[0].amount).toBe(421_250_000n);

    // Export JSON must succeed without BigInt serialisation errors.
    const exported = await apiCall(
      'GET',
      `/api/invoices/export?sellerPublicKey=${SELLER}`,
    );
    expect(exported.status).toBe(200);
    expect(exported.body).toHaveLength(1);
    expect(exported.body[0].amount).toBe('42.1250000');
    expect(exported.body[0].amountStroops).toBe('421250000');

    // Re-importing the new string-based backup after clearing storage also succeeds.
    storage.clear();
    const reimported = await apiCall(
      'POST',
      `/api/invoices/import?sellerPublicKey=${SELLER}`,
      exported.body,
    );
    expect(reimported.status).toBe(200);
    expect(reimported.body.data).toEqual({ imported: 1, skippedIds: [] });
    expect(storage.getInvoiceById('legacy-numeric-1')?.amount).toBe(421_250_000n);
  });
});
