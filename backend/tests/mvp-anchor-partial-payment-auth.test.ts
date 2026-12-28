import { sellerHeaders } from './seller-session-fixture';
/**
 * The anchor and partial-payment writes are seller-only and only accept a
 * confirmed on-chain transaction. These tests drive the HTTP endpoints and
 * assert that a caller who cannot prove ownership or a real transaction
 * changes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'http';
import * as StellarSdk from '@stellar/stellar-sdk';
import { setConfigForTests } from '../src/config/env';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const OTHER_SELLER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const PAYER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const CONTRACT_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const ANCHOR_TX_HASH = 'c'.repeat(64);
const PAYMENT_TX_HASH = 'd'.repeat(64);

const getTransaction = vi.fn();
const { rpcGetTransaction, rpcGetAnchor } = vi.hoisted(() => ({
  rpcGetTransaction: vi.fn(),
  rpcGetAnchor: vi.fn(),
}));

vi.mock('../src/services/stellar.service', () => ({
  default: {
    getTransaction: (hash: string) => getTransaction(hash),
  },
}));

vi.mock('../src/services/soroban-rpc-client', () => ({
  SorobanRpcClient: class {
    getTransaction(hash: string) {
      return rpcGetTransaction(hash);
    }

    getAnchor(contractId: string, seller: string, invoiceId: string) {
      return rpcGetAnchor(contractId, seller, invoiceId);
    }
  },
}));

const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');
const { computeCanonicalDigest } = await import('../src/utils/canonical-proof');

let server: Server;
let baseUrl: string;
let memoCounter = 0;

function seedInvoice(amount = 1.5) {
  memoCounter += 1;
  return memoryStorage.createInvoice({
    sellerPublicKey: SELLER,
    amount,
    assetCode: 'XLM',
    memo: `AUTH-${memoCounter}`,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  });
}

function seedPaidInvoice() {
  const invoice = seedInvoice();
  return memoryStorage.markAsPaid(invoice.id, 'e'.repeat(64), PAYER, { ledger: 42 })!;
}

function anchorReceipt(invoiceId: string, digest: string) {
  const envelopeXdr = new StellarSdk.TransactionBuilder(new StellarSdk.Account(SELLER, '1'), {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(
      new StellarSdk.Contract(CONTRACT_ID).call(
        'anchor',
        new StellarSdk.Address(SELLER).toScVal(),
        StellarSdk.nativeToScVal(invoiceId, { type: 'string' }),
        StellarSdk.nativeToScVal(Buffer.from(digest, 'hex'), { type: 'bytes' }),
      ),
    )
    .setTimeout(30)
    .build()
    .toXDR();
  return { status: 'SUCCESS' as const, envelopeXdr };
}

async function call(method: 'GET' | 'POST', path: string, body?: unknown, session: string | null = SELLER) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: sellerHeaders(session ?? undefined, body !== undefined),
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: (await response.json()) as any };
}

beforeEach(async () => {
  setConfigForTests({ RECEIPT_ANCHOR_CONTRACT_ID: CONTRACT_ID });
  memoryStorage.clear();
  memoCounter = 0;
  getTransaction.mockReset();
  rpcGetTransaction.mockReset();
  rpcGetAnchor.mockReset();

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  setConfigForTests({});
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('POST /api/invoices/:id/anchor', () => {
  it('refuses a caller that has no seller session', async () => {
    const invoice = seedPaidInvoice();
    const digest = computeCanonicalDigest(invoice);

    const { status } = await call('POST', `/api/invoices/${invoice.id}/anchor`, {
      digest,
      txHash: ANCHOR_TX_HASH,
    }, null);

    expect(status).toBe(401);
    expect(getTransaction).not.toHaveBeenCalled();
    expect(memoryStorage.getInvoiceById(invoice.id)?.anchoringTxHash).toBeUndefined();
  });

  it('refuses a seller that does not own the invoice', async () => {
    const invoice = seedPaidInvoice();
    const digest = computeCanonicalDigest(invoice);

    const { status } = await call('POST', `/api/invoices/${invoice.id}/anchor`, {
      digest,
      txHash: ANCHOR_TX_HASH,
      sellerPublicKey: SELLER,
    }, OTHER_SELLER);

    expect(status).toBe(404);
    expect(memoryStorage.getInvoiceById(invoice.id)?.anchoringTxHash).toBeUndefined();
  });

  it('does not store a hash missing from the chain', async () => {
    const invoice = seedPaidInvoice();
    const digest = computeCanonicalDigest(invoice);
    rpcGetTransaction.mockResolvedValueOnce({ status: 'NOT_FOUND' });
    rpcGetAnchor.mockResolvedValueOnce(null);

    const { status, body } = await call('POST', `/api/invoices/${invoice.id}/anchor`, {
      digest,
      txHash: ANCHOR_TX_HASH,
      sellerPublicKey: SELLER,
    });

    expect(status).toBe(202);
    expect(body.code).toBe('ANCHOR_TX_NOT_FINAL');
    expect(memoryStorage.getInvoiceById(invoice.id)?.anchoringTxHash).toBeUndefined();
  });

  it('does not store a transaction that is not the anchor call', async () => {
    const invoice = seedPaidInvoice();
    const digest = computeCanonicalDigest(invoice);
    const invalid = new StellarSdk.TransactionBuilder(new StellarSdk.Account(SELLER, '1'), {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: StellarSdk.Networks.TESTNET,
    }).addOperation(StellarSdk.Operation.payment({
      destination: OTHER_SELLER,
      asset: StellarSdk.Asset.native(),
      amount: '1',
    })).setTimeout(30).build().toXDR();
    rpcGetTransaction.mockResolvedValueOnce({ status: 'SUCCESS', envelopeXdr: invalid });

    const { status, body } = await call('POST', `/api/invoices/${invoice.id}/anchor`, {
      digest,
      txHash: ANCHOR_TX_HASH,
      sellerPublicKey: SELLER,
    });

    expect(status).toBe(400);
    expect(body.code).toBe('WRONG_CONTRACT');
    expect(memoryStorage.getInvoiceById(invoice.id)?.anchoringTxHash).toBeUndefined();
  });

  it('stores the hash of a confirmed seller anchor call', async () => {
    const invoice = seedPaidInvoice();
    const digest = computeCanonicalDigest(invoice);
    rpcGetTransaction.mockResolvedValueOnce(anchorReceipt(invoice.id, digest));
    rpcGetAnchor.mockResolvedValueOnce({ invoiceId: invoice.id, digest });

    const { status, body } = await call('POST', `/api/invoices/${invoice.id}/anchor`, {
      digest,
      txHash: ANCHOR_TX_HASH,
      sellerPublicKey: SELLER,
    });

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(memoryStorage.getInvoiceById(invoice.id)?.anchoringTxHash).toBe(ANCHOR_TX_HASH);
  });

  it('uses the on-chain state when Soroban RPC has pruned the transaction', async () => {
    const invoice = seedPaidInvoice();
    const digest = computeCanonicalDigest(invoice);
    rpcGetTransaction.mockResolvedValueOnce({ status: 'NOT_FOUND' });
    rpcGetAnchor.mockResolvedValueOnce({ invoiceId: invoice.id, digest });

    const { status, body } = await call('POST', `/api/invoices/${invoice.id}/anchor`, {
      digest,
      txHash: ANCHOR_TX_HASH,
    });

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(memoryStorage.getInvoiceById(invoice.id)?.anchoringTxHash).toBe(ANCHOR_TX_HASH);
  });

  it('rejects a successful transaction when the contract state has another digest', async () => {
    const invoice = seedPaidInvoice();
    const digest = computeCanonicalDigest(invoice);
    rpcGetTransaction.mockResolvedValueOnce(anchorReceipt(invoice.id, digest));
    rpcGetAnchor.mockResolvedValueOnce({ invoiceId: invoice.id, digest: 'ff'.repeat(32) });

    const { status, body } = await call('POST', `/api/invoices/${invoice.id}/anchor`, {
      digest,
      txHash: ANCHOR_TX_HASH,
    });

    expect(status).toBe(400);
    expect(body.code).toBe('WRONG_DIGEST');
    expect(memoryStorage.getInvoiceById(invoice.id)?.anchoringTxHash).toBeUndefined();
  });
});

describe('POST /api/invoices/:id/anchor/verify', () => {
  it('verifies recorded anchors from contract state when RPC no longer has the envelope', async () => {
    const invoice = seedPaidInvoice();
    const digest = computeCanonicalDigest(invoice);
    memoryStorage.updateInvoice(invoice.id, { anchoringTxHash: ANCHOR_TX_HASH });
    rpcGetTransaction.mockResolvedValueOnce({ status: 'NOT_FOUND' });
    rpcGetAnchor.mockResolvedValueOnce({ invoiceId: invoice.id, digest });

    const { status, body } = await call(
      'POST',
      `/api/invoices/${invoice.id}/anchor/verify`,
    );

    expect(status).toBe(200);
    expect(body.data).toEqual({ verified: true, txHash: ANCHOR_TX_HASH });
  });
});

describe('POST /api/invoices/:id/partial-payment', () => {
  it('refuses a caller that has no seller session and appends no history', async () => {
    const invoice = seedInvoice();

    const { status } = await call('POST', `/api/invoices/${invoice.id}/partial-payment`, {
      txHash: PAYMENT_TX_HASH,
    }, null);

    expect(status).toBe(401);
    expect(memoryStorage.getStatusHistory(invoice.id).map((row) => row.status)).toEqual([
      'CREATED',
    ]);
  });

  it('refuses a seller that does not own the invoice', async () => {
    const invoice = seedInvoice();

    const { status } = await call('POST', `/api/invoices/${invoice.id}/partial-payment`, {
      txHash: PAYMENT_TX_HASH,
      sellerPublicKey: SELLER,
    }, OTHER_SELLER);

    expect(status).toBe(404);
    expect(memoryStorage.getStatusHistory(invoice.id).map((row) => row.status)).toEqual([
      'CREATED',
    ]);
  });

  it('does not record a full payment as partial', async () => {
    const invoice = seedInvoice(1.5);
    getTransaction.mockResolvedValueOnce({
      transaction: { memo: invoice.memo, memo_type: 'text', source_account: PAYER },
      operations: [
        {
          type: 'payment',
          to: SELLER,
          from: PAYER,
          amount: '1.5000000',
          asset_type: 'native',
        },
      ],
    });

    const { status } = await call('POST', `/api/invoices/${invoice.id}/partial-payment`, {
      txHash: PAYMENT_TX_HASH,
      sellerPublicKey: SELLER,
    });

    expect(status).toBe(400);
    expect(memoryStorage.getStatusHistory(invoice.id).map((row) => row.status)).toEqual([
      'CREATED',
    ]);
  });

  it('records a confirmed partial payment for the owning seller', async () => {
    const invoice = seedInvoice(1.5);
    getTransaction.mockResolvedValueOnce({
      transaction: { memo: invoice.memo, memo_type: 'text', source_account: PAYER },
      operations: [
        {
          type: 'payment',
          to: SELLER,
          from: PAYER,
          amount: '0.5000000',
          asset_type: 'native',
        },
      ],
    });

    const { status, body } = await call('POST', `/api/invoices/${invoice.id}/partial-payment`, {
      txHash: PAYMENT_TX_HASH,
      sellerPublicKey: SELLER,
    });

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(memoryStorage.getStatusHistory(invoice.id).map((row) => row.status)).toEqual([
      'CREATED',
      'PARTIALLY_PAID',
    ]);
  });
});
