import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { Keypair, WebAuth } from '@stellar/stellar-sdk';
import app from '../src/server-mvp';
import memoryStorage from '../src/storage/memory-storage';
import { loadAuthConfig, type AuthConfig } from '../src/services/wallet-session';
import { NETWORK_PASSPHRASE } from '../src/config/stellar';
import { SIMULATED_PAYER_PUBLIC_KEY } from '../src/utils/payer-lookup';

const getTransaction = vi.fn();

vi.mock('../src/services/stellar.service', () => ({
  default: {
    getTransaction: (hash: string) => getTransaction(hash),
  },
}));

const SELLER = Keypair.random();
const PAYER = Keypair.random();
const OTHER_PAYER = Keypair.random();
const FEE_SOURCE = Keypair.random();

const config = loadAuthConfig({ NODE_ENV: 'test' }, NETWORK_PASSPHRASE) as AuthConfig;

let memoCounter = 0;

function nextMemo(prefix: string) {
  memoCounter += 1;
  return `${prefix}-${memoCounter}`;
}

function seedInvoice(overrides: Record<string, unknown> = {}) {
  return memoryStorage.createInvoice({
    sellerPublicKey: SELLER.publicKey(),
    sellerName: 'Northwind Studio',
    sellerEmail: 'seller@example.com',
    customerEmail: 'buyer@example.com',
    amount: 10,
    assetCode: 'XLM',
    memo: nextMemo('RCPT'),
    expiresAt: new Date(Date.now() + 86_400_000),
    ...overrides,
  });
}

async function sessionFor(account: Keypair): Promise<string> {
  const challengeResponse = await request(app)
    .get('/api/auth/challenge')
    .query({ account: account.publicKey() })
    .expect(200);

  const challenge = WebAuth.readChallengeTx(
    challengeResponse.body.transaction,
    config.signer.publicKey(),
    NETWORK_PASSPHRASE,
    config.domain,
    config.domain,
  ).tx;
  challenge.sign(account);

  const tokenResponse = await request(app)
    .post('/api/auth/token')
    .send({ transaction: challenge.toXDR() })
    .expect(200);

  return tokenResponse.body.token as string;
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

beforeEach(() => {
  memoryStorage.clear();
  memoCounter = 0;
  getTransaction.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('payer receipts', () => {
  it('requires a wallet session', async () => {
    await request(app).get('/api/payer/receipts').expect(401);
  });

  it('lists a fully paid invoice for the paying account', async () => {
    const invoice = seedInvoice();
    memoryStorage.recordPayment(
      invoice.id,
      {
        txHash: 'a'.repeat(64),
        amount: '10',
        payerPublicKey: PAYER.publicKey(),
        ledger: 44,
        paidAt: new Date('2026-12-01T00:00:00.000Z'),
      },
      '10',
      true,
    );

    const token = await sessionFor(PAYER);
    const list = await request(app)
      .get('/api/payer/receipts')
      .set(auth(token))
      .expect(200);

    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].id).toBe(invoice.id);
    expect(list.body.data[0].status).toBe('PAID');
    expect(list.body.data[0].sellerName).toBe('Northwind Studio');
    expect(list.body.data[0].customerEmail).toBeUndefined();
    expect(list.body.data[0].sellerEmail).toBeUndefined();
    expect(list.body.pagination.total).toBe(1);

    const detail = await request(app)
      .get(`/api/payer/receipts/${invoice.id}`)
      .set(auth(token))
      .expect(200);

    expect(detail.body.data.paymentTxHash).toBe('a'.repeat(64));
    expect(detail.body.data.ledger).toBe(44);
    expect(detail.body.data.paidAt).toBe('2026-12-01T00:00:00.000Z');
    expect(detail.body.data.proofDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('lists a partial payment with this payer contribution and remaining balance', async () => {
    const invoice = seedInvoice();
    memoryStorage.recordPayment(
      invoice.id,
      {
        txHash: 'b'.repeat(64),
        amount: '4',
        payerPublicKey: PAYER.publicKey(),
        ledger: 10,
        paidAt: new Date(),
      },
      '4',
      false,
    );

    const token = await sessionFor(PAYER);
    const list = await request(app)
      .get('/api/payer/receipts')
      .set(auth(token))
      .expect(200);

    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].payerContribution).toBe('4');
    expect(list.body.data[0].remainingAmount).toBe('6');
    expect(list.body.data[0].status).toBe('PENDING');
  });

  it('shows each payer only their own contribution on a multi-payer invoice', async () => {
    const invoice = seedInvoice();
    memoryStorage.recordPayment(
      invoice.id,
      {
        txHash: 'c'.repeat(64),
        amount: '3',
        payerPublicKey: PAYER.publicKey(),
        ledger: 11,
        paidAt: new Date(),
      },
      '3',
      false,
    );
    memoryStorage.recordPayment(
      invoice.id,
      {
        txHash: 'd'.repeat(64),
        amount: '7',
        payerPublicKey: OTHER_PAYER.publicKey(),
        ledger: 12,
        paidAt: new Date(),
      },
      '10',
      true,
    );

    const payerToken = await sessionFor(PAYER);
    const otherToken = await sessionFor(OTHER_PAYER);

    const payerList = await request(app)
      .get('/api/payer/receipts')
      .set(auth(payerToken))
      .expect(200);
    const otherList = await request(app)
      .get('/api/payer/receipts')
      .set(auth(otherToken))
      .expect(200);

    expect(payerList.body.data[0].payerContribution).toBe('3');
    expect(payerList.body.data[0].payments).toHaveLength(1);
    expect(payerList.body.data[0].payments[0].payerPublicKey).toBe(PAYER.publicKey());
    expect(payerList.body.data[0].paymentTxHash).toBe('c'.repeat(64));
    expect(payerList.body.data[0].proofCanonical).toContain(PAYER.publicKey());
    expect(payerList.body.data[0].proofCanonical).toContain('c'.repeat(64));
    expect(payerList.body.data[0].proofCanonical).not.toContain(OTHER_PAYER.publicKey());
    expect(otherList.body.data[0].payerContribution).toBe('7');
    expect(otherList.body.data[0].payments[0].payerPublicKey).toBe(OTHER_PAYER.publicKey());
    expect(otherList.body.data[0].proofCanonical).toContain(OTHER_PAYER.publicKey());
    expect(otherList.body.data[0].proofDigest).not.toBe(payerList.body.data[0].proofDigest);
  });

  it('includes refund hash and timestamp for a refunded invoice', async () => {
    const invoice = seedInvoice();
    memoryStorage.recordPayment(
      invoice.id,
      {
        txHash: 'e'.repeat(64),
        amount: '10',
        payerPublicKey: PAYER.publicKey(),
        ledger: 20,
        paidAt: new Date(),
      },
      '10',
      true,
    );
    memoryStorage.markAsRefunded(invoice.id, 'f'.repeat(64), {
      ledger: 21,
      refundedAt: new Date('2026-12-02T00:00:00.000Z'),
    });

    const token = await sessionFor(PAYER);
    const detail = await request(app)
      .get(`/api/payer/receipts/${invoice.id}`)
      .set(auth(token))
      .expect(200);

    expect(detail.body.data.status).toBe('REFUNDED');
    expect(detail.body.data.refundTxHash).toBe('f'.repeat(64));
    expect(detail.body.data.refundedAt).toBe('2026-12-02T00:00:00.000Z');
  });

  it('returns 404 when the session account did not pay the invoice', async () => {
    const invoice = seedInvoice();
    memoryStorage.recordPayment(
      invoice.id,
      {
        txHash: '1'.repeat(64),
        amount: '10',
        payerPublicKey: PAYER.publicKey(),
        ledger: 30,
        paidAt: new Date(),
      },
      '10',
      true,
    );

    const token = await sessionFor(OTHER_PAYER);
    await request(app)
      .get(`/api/payer/receipts/${invoice.id}`)
      .set(auth(token))
      .expect(404);

    const list = await request(app)
      .get('/api/payer/receipts')
      .set(auth(token))
      .expect(200);
    expect(list.body.data).toHaveLength(0);
  });

  it('does not list seller invoices that this account did not pay', async () => {
    const ownSale = seedInvoice({ sellerPublicKey: PAYER.publicKey() });
    memoryStorage.recordPayment(
      ownSale.id,
      {
        txHash: '2'.repeat(64),
        amount: '10',
        payerPublicKey: OTHER_PAYER.publicKey(),
        ledger: 31,
        paidAt: new Date(),
      },
      '10',
      true,
    );

    const paidByMe = seedInvoice();
    memoryStorage.recordPayment(
      paidByMe.id,
      {
        txHash: '3'.repeat(64),
        amount: '10',
        payerPublicKey: PAYER.publicKey(),
        ledger: 32,
        paidAt: new Date(),
      },
      '10',
      true,
    );

    const token = await sessionFor(PAYER);
    const list = await request(app)
      .get('/api/payer/receipts')
      .set(auth(token))
      .expect(200);

    expect(list.body.data.map((row: { id: string }) => row.id)).toEqual([paidByMe.id]);
  });

  it('never matches a simulated placeholder payer to a real account', async () => {
    const invoice = seedInvoice();
    memoryStorage.markAsPaid(invoice.id, 'MOCK_TX_SIM', SIMULATED_PAYER_PUBLIC_KEY, {
      ledger: 1,
    });

    const token = await sessionFor(PAYER);
    const list = await request(app)
      .get('/api/payer/receipts')
      .set(auth(token))
      .expect(200);
    expect(list.body.data).toHaveLength(0);

    await request(app)
      .get(`/api/payer/receipts/${invoice.id}`)
      .set(auth(token))
      .expect(404);
  });

  it('pages receipts without returning the full set', async () => {
    for (let i = 0; i < 3; i += 1) {
      const invoice = seedInvoice();
      memoryStorage.recordPayment(
        invoice.id,
        {
          txHash: String(i).repeat(64).slice(0, 64),
          amount: '10',
          payerPublicKey: PAYER.publicKey(),
          ledger: 40 + i,
          paidAt: new Date(Date.now() + i * 1000),
        },
        '10',
        true,
      );
    }

    const token = await sessionFor(PAYER);
    const page = await request(app)
      .get('/api/payer/receipts')
      .query({ limit: 2, offset: 0 })
      .set(auth(token))
      .expect(200);

    expect(page.body.data).toHaveLength(2);
    expect(page.body.pagination.total).toBe(3);
    expect(page.body.pagination.limit).toBe(2);

    const next = await request(app)
      .get('/api/payer/receipts')
      .query({ limit: 2, offset: 2 })
      .set(auth(token))
      .expect(200);
    expect(next.body.data).toHaveLength(1);
  });

  it('stores the inner source of a fee-bumped payment and finds it by that payer', async () => {
    const invoice = seedInvoice({ amount: 1.5 });
    const txHash = '9'.repeat(64);
    getTransaction.mockResolvedValue({
      transaction: {
        successful: true,
        memo: invoice.memo,
        memo_type: 'text',
        source_account: PAYER.publicKey(),
        fee_account: FEE_SOURCE.publicKey(),
        ledger_sequence: 99,
        created_at: new Date().toISOString(),
        preconditions: {
          timebounds: { max_time: String(Math.floor(Date.now() / 1000) + 3600) },
        },
        inner_transaction: {
          hash: '8'.repeat(64),
          signatures: ['inner-signature'],
          max_fee: '100',
        },
      },
      operations: [
        {
          type: 'payment',
          to: SELLER.publicKey(),
          from: FEE_SOURCE.publicKey(),
          source_account: PAYER.publicKey(),
          amount: '1.5000000',
          asset_type: 'native',
        },
      ],
    });

    await request(app)
      .post(`/api/invoices/${invoice.id}/verify`)
      .send({ txHash })
      .expect(200);

    const stored = memoryStorage.getInvoiceById(invoice.id);
    expect(stored?.payerPublicKey).toBe(PAYER.publicKey());
    expect(stored?.payments[0]?.payerPublicKey).toBe(PAYER.publicKey());

    const payerToken = await sessionFor(PAYER);
    const feeToken = await sessionFor(FEE_SOURCE);

    const payerList = await request(app)
      .get('/api/payer/receipts')
      .set(auth(payerToken))
      .expect(200);
    expect(payerList.body.data).toHaveLength(1);

    const feeList = await request(app)
      .get('/api/payer/receipts')
      .set(auth(feeToken))
      .expect(200);
    expect(feeList.body.data).toHaveLength(0);
  });
});
