/**
 * Payer receipts (GET /api/payer/receipts) and the payer token audience:
 * payer and seller tokens come from the same challenge but are never
 * accepted for each other.
 */
import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/server-mvp';
import memoryStorage from '../src/storage/memory-storage';
import { clearRateLimitStore } from '../src/middleware/rate-limit-stub';
import { UNFUNDED_ACCOUNT } from '../src/services/auth.service';
import stellarService from '../src/services/stellar.service';
import { MemorySessionStore, resetSessionStore, setSessionStore } from '../src/storage/session-store';
import { SIMULATED_PAYER_PUBLIC_KEY } from '../src/utils/payer-lookup';

const SELLER = Keypair.random();
const PAYER = Keypair.random();
const OTHER_PAYER = Keypair.random();

let memoCounter = 0;
const txHash = () => Keypair.random().rawPublicKey().toString('hex');

function seedInvoice(overrides: Record<string, unknown> = {}) {
  memoCounter += 1;
  return memoryStorage.createInvoice({
    sellerPublicKey: SELLER.publicKey(),
    sellerName: 'Northwind Studio',
    sellerEmail: 'seller@example.com',
    customerEmail: 'buyer@example.com',
    amount: 10,
    assetCode: 'XLM',
    memo: `RCPT-${memoCounter}`,
    expiresAt: new Date(Date.now() + 86_400_000),
    ...overrides,
  });
}

function pay(invoiceId: string, payer: Keypair, amount: string, received: string, paid: boolean, hash = txHash(), paidAt = new Date()) {
  memoryStorage.recordPayment(
    invoiceId,
    { txHash: hash, amount, payerPublicKey: payer.publicKey(), ledger: 40, paidAt },
    received,
    paid,
  );
  return hash;
}

async function signedChallenge(account: Keypair): Promise<string> {
  const challenge = await request(app).get('/api/auth/challenge')
    .query({ account: account.publicKey() }).expect(200);
  const tx = TransactionBuilder.fromXDR(challenge.body.transaction, challenge.body.network_passphrase);
  tx.sign(account);
  return tx.toXDR();
}

async function payerToken(account: Keypair): Promise<string> {
  const response = await request(app).post('/api/auth/payer-token')
    .send({ transaction: await signedChallenge(account) }).expect(200);
  expect(response.body.refreshToken).toBeUndefined();
  return response.body.token as string;
}

async function sellerSessionToken(account: Keypair): Promise<string> {
  const response = await request(app).post('/api/auth/token')
    .send({ transaction: await signedChallenge(account) }).expect(200);
  return response.body.token as string;
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

beforeEach(() => {
  memoryStorage.clear();
  clearRateLimitStore();
  setSessionStore(new MemorySessionStore());
  // The test accounts are not on the ledger: the master key signs alone.
  vi.spyOn(stellarService, 'loadAccountAuthState').mockResolvedValue(UNFUNDED_ACCOUNT);
});

afterEach(() => {
  vi.restoreAllMocks();
  resetSessionStore();
});

describe('payer token audience', () => {
  it('requires a payer token', async () => {
    const response = await request(app).get('/api/payer/receipts').expect(401);
    expect(response.body.code).toBe('SESSION_REQUIRED');
  });

  it('rejects a seller session on the receipts routes', async () => {
    const seller = await sellerSessionToken(PAYER);
    const response = await request(app).get('/api/payer/receipts').set(auth(seller)).expect(401);
    expect(response.body.code).toBe('INVALID_SESSION');
  });

  it('rejects a payer token on seller routes', async () => {
    const token = await payerToken(SELLER);
    expect((await request(app).get('/api/auth/session').set(auth(token)).expect(401)).body.code)
      .toBe('INVALID_SESSION');
    await request(app).get('/api/invoices').set(auth(token)).expect(401);
    // Owner-only fields stay hidden: the payer token is not a seller session.
    const invoice = seedInvoice();
    const view = await request(app).get(`/api/invoices/${invoice.id}`).set(auth(token)).expect(200);
    expect(view.body.data.sellerEmail).toBeUndefined();
  });

  it('consumes the challenge, so it cannot also buy a seller session', async () => {
    const signed = await signedChallenge(PAYER);
    await request(app).post('/api/auth/payer-token').send({ transaction: signed }).expect(200);
    const replay = await request(app).post('/api/auth/token').send({ transaction: signed }).expect(401);
    expect(replay.body.code).toBe('CHALLENGE_ALREADY_USED');
  });

  it('rejects a challenge signed by another key', async () => {
    const challenge = await request(app).get('/api/auth/challenge')
      .query({ account: PAYER.publicKey() }).expect(200);
    const tx = TransactionBuilder.fromXDR(challenge.body.transaction, challenge.body.network_passphrase);
    tx.sign(OTHER_PAYER);
    const response = await request(app).post('/api/auth/payer-token').send({ transaction: tx.toXDR() }).expect(401);
    expect(response.body.code).toBe('INVALID_CHALLENGE');
  });
});

describe('payer receipts', () => {
  it('lists a fully paid invoice without contact fields', async () => {
    const invoice = seedInvoice();
    const paidAt = new Date('2026-12-01T00:00:00.000Z');
    const hash = pay(invoice.id, PAYER, '10', '10', true, txHash(), paidAt);

    const token = await payerToken(PAYER);
    const list = await request(app).get('/api/payer/receipts').set(auth(token)).expect(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ id: invoice.id, status: 'PAID', sellerName: 'Northwind Studio' });
    expect(list.body.data[0].customerEmail).toBeUndefined();
    expect(list.body.data[0].sellerEmail).toBeUndefined();
    expect(list.body.pagination).toMatchObject({ total: 1, offset: 0 });

    const detail = await request(app).get(`/api/payer/receipts/${invoice.id}`).set(auth(token)).expect(200);
    expect(detail.body.data).toMatchObject({ paymentTxHash: hash, ledger: 40, paidAt: paidAt.toISOString() });
    // This payer made the settling payment, so the receipt carries its digest.
    expect(detail.body.data.receiptDigest?.hex).toMatch(/^[0-9a-f]{64}$/);
    expect(detail.body.data.receiptFields).toMatchObject({ payerPublicKey: PAYER.publicKey(), paymentTxHash: hash });
  });

  it('shows a partial payment with this payer contribution and the remaining balance', async () => {
    const invoice = seedInvoice();
    pay(invoice.id, PAYER, '4', '4', false);
    const token = await payerToken(PAYER);
    const list = await request(app).get('/api/payer/receipts').set(auth(token)).expect(200);
    expect(list.body.data[0]).toMatchObject({ payerContribution: '4', remainingAmount: '6', status: 'PENDING' });
  });

  it('shows each payer only their own payments and proof on a shared invoice', async () => {
    const invoice = seedInvoice();
    const mine = pay(invoice.id, PAYER, '3', '3', false);
    const theirs = pay(invoice.id, OTHER_PAYER, '7', '10', true);

    const [payerList, otherList] = await Promise.all([
      payerToken(PAYER).then((token) => request(app).get('/api/payer/receipts').set(auth(token)).expect(200)),
      payerToken(OTHER_PAYER).then((token) => request(app).get('/api/payer/receipts').set(auth(token)).expect(200)),
    ]);
    const a = payerList.body.data[0];
    const b = otherList.body.data[0];
    expect(a).toMatchObject({ payerContribution: '3', paymentTxHash: mine, payerPublicKey: PAYER.publicKey() });
    expect(a.payments).toHaveLength(1);
    // The digest describes the settling payment, which the other payer made:
    // this payer's receipt carries no digest and nothing of that payment.
    expect(a.receiptDigest).toBeUndefined();
    expect(a.receiptFields).toBeUndefined();
    expect(a.deprecatedLegacyProofDigest).toBeUndefined();
    expect(a.deprecatedLegacyProofCanonical).toBeUndefined();
    expect(JSON.stringify(a)).not.toContain(OTHER_PAYER.publicKey());
    expect(JSON.stringify(a)).not.toContain(theirs);
    expect(b).toMatchObject({ payerContribution: '7', paymentTxHash: theirs, payerPublicKey: OTHER_PAYER.publicKey() });
    expect(b.receiptDigest?.hex).toMatch(/^[0-9a-f]{64}$/);
    expect(b.receiptFields).toMatchObject({ payerPublicKey: OTHER_PAYER.publicKey(), paymentTxHash: theirs });
    expect(JSON.stringify(b)).not.toContain(mine);
  });

  it('includes the refund of a refunded invoice', async () => {
    const invoice = seedInvoice();
    pay(invoice.id, PAYER, '10', '10', true);
    const refund = txHash();
    memoryStorage.markAsRefunded(invoice.id, refund, { ledger: 41, refundedAt: new Date('2026-12-02T00:00:00.000Z') });
    const token = await payerToken(PAYER);
    const detail = await request(app).get(`/api/payer/receipts/${invoice.id}`).set(auth(token)).expect(200);
    expect(detail.body.data).toMatchObject({ status: 'REFUNDED', refundTxHash: refund, refundedAt: '2026-12-02T00:00:00.000Z' });
  });

  it('returns 404 for an invoice this account did not pay, including its own sales', async () => {
    const paidByOther = seedInvoice();
    pay(paidByOther.id, OTHER_PAYER, '10', '10', true);
    const ownSale = seedInvoice({ sellerPublicKey: PAYER.publicKey() });
    pay(ownSale.id, OTHER_PAYER, '10', '10', true);

    const token = await payerToken(PAYER);
    expect((await request(app).get(`/api/payer/receipts/${paidByOther.id}`).set(auth(token)).expect(404)).body.code)
      .toBe('RECEIPT_NOT_FOUND');
    await request(app).get(`/api/payer/receipts/${ownSale.id}`).set(auth(token)).expect(404);
    const list = await request(app).get('/api/payer/receipts').set(auth(token)).expect(200);
    expect(list.body.data).toHaveLength(0);
  });

  it('never matches the simulated placeholder payer', async () => {
    const invoice = seedInvoice();
    memoryStorage.markAsPaid(invoice.id, txHash(), SIMULATED_PAYER_PUBLIC_KEY, { ledger: 1 });
    const token = await payerToken(PAYER);
    expect((await request(app).get('/api/payer/receipts').set(auth(token)).expect(200)).body.data).toHaveLength(0);
    await request(app).get(`/api/payer/receipts/${invoice.id}`).set(auth(token)).expect(404);
  });

  it('pages receipts, newest payment first', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const invoice = seedInvoice();
      pay(invoice.id, PAYER, '10', '10', true, txHash(), new Date(Date.now() + (i + 1) * 60_000));
      ids.push(invoice.id);
    }
    const token = await payerToken(PAYER);
    const first = await request(app).get('/api/payer/receipts').query({ limit: 2, offset: 0 }).set(auth(token)).expect(200);
    expect(first.body.data.map((row: { id: string }) => row.id)).toEqual([ids[2], ids[1]]);
    expect(first.body.pagination).toEqual({ limit: 2, offset: 0, total: 3 });
    const next = await request(app).get('/api/payer/receipts').query({ limit: 2, offset: 2 }).set(auth(token)).expect(200);
    expect(next.body.data.map((row: { id: string }) => row.id)).toEqual([ids[0]]);
  });
});
