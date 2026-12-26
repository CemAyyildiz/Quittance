import { Account, Keypair, MuxedAccount } from '@stellar/stellar-sdk';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import app from '../src/server-mvp';
import storage from '../src/storage/memory-storage';
import { clearRateLimitStore } from '../src/middleware/rate-limit-stub';
import { sellerAuthorization, sellerToken } from './seller-session-fixture';

const seller = Keypair.random().publicKey();
const other = Keypair.random().publicKey();
const base = '/api/invoices';
const id = 'seller-authorization';

beforeEach(() => {
  clearRateLimitStore();
  storage.clear();
  storage.createInvoice({
    id, sellerPublicKey: seller, amount: 1, memo: 'SESSION',
    customerName: 'Private customer', customerEmail: 'customer@example.test',
  });
});

describe('seller-scoped invoice routes', () => {
  it.each([
    ['get', '/history'], ['get', '/proof-digest'],
    ['post', '/cancel'], ['post', '/duplicate'], ['post', '/uncollectible'],
    ['post', '/extend-expiry'], ['post', '/refund'], ['post', '/partial-payment'],
    ['post', '/anchor/prepare'], ['post', '/anchor'], ['post', '/send'], ['post', '/proof-link'],
  ] as const)('%s %s needs the owner session', async (verb, suffix) => {
    const url = `${base}/${id}${suffix}`;

    const anonymous = await request(app)[verb](url).query({ sellerPublicKey: seller }).send({ sellerPublicKey: seller });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).toMatchObject({ success: false, code: 'SESSION_REQUIRED' });

    const invalid = await request(app)[verb](url).set('Authorization', 'Bearer not.a.token');
    expect(invalid.status).toBe(401);
    expect(invalid.body.code).toBe('INVALID_SESSION');

    // A key in the request does not make another seller the owner.
    const foreign = await request(app)[verb](url).query({ sellerPublicKey: seller })
      .set('Authorization', sellerAuthorization(other)).send({ sellerPublicKey: seller });
    expect(foreign.status).toBe(404);
    expect(foreign.body).toMatchObject({ success: false, code: 'INVOICE_NOT_FOUND', error: 'Invoice not found' });

    const missing = await request(app)[verb](`${base}/missing-invoice${suffix}`)
      .set('Authorization', sellerAuthorization(seller));
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('INVOICE_NOT_FOUND');

    const owner = await request(app)[verb](url).set('Authorization', sellerAuthorization(seller));
    expect([401, 403, 404, 500]).not.toContain(owner.status);
  });

  it.each([
    ['get', ''], ['get', '/stats'], ['get', '/export'], ['get', '/export.csv'],
    ['get', '/csv'], ['post', '/import'], ['post', ''], ['post', '/lookup'],
  ] as const)('%s /api/invoices%s needs a session', async (verb, suffix) => {
    const response = await request(app)[verb](base + suffix).query({ sellerPublicKey: seller });
    expect(response.status).toBe(401);
    expect(response.body.code).toBe('SESSION_REQUIRED');
  });

  it('lists only the session seller\'s invoices, whatever the query says', async () => {
    const [mine, theirs] = await Promise.all([
      request(app).get(base).set('Authorization', sellerAuthorization(seller)),
      request(app).get(base).query({ sellerPublicKey: seller }).set('Authorization', sellerAuthorization(other)),
    ]);
    expect(mine.status).toBe(200);
    expect(mine.body.data.map((invoice: { id: string }) => invoice.id)).toEqual([id]);
    expect(theirs.status).toBe(200);
    expect(theirs.body.data).toEqual([]);
  });

  it('keeps the invoice read public and shows private contacts only to the owner', async () => {
    const read = () => request(app).get(`${base}/${id}`).query({ sellerPublicKey: seller });
    const [anonymous, owner, otherSeller, badToken] = await Promise.all([
      read(),
      read().set('Authorization', sellerAuthorization(seller)),
      read().set('Authorization', sellerAuthorization(other)),
      read().set('Authorization', 'Bearer not.a.token'),
    ]);
    for (const publicView of [anonymous, otherSeller, badToken]) {
      expect(publicView.status).toBe(200);
      expect(publicView.body.data.customerEmail).toBeUndefined();
    }
    expect(owner.status).toBe(200);
    expect(owner.body.data.customerEmail).toBe('customer@example.test');
    expect(anonymous.headers['cache-control']).toBe('private, no-store');
    expect(anonymous.headers.vary).toMatch(/Authorization/i);
  });

  it('keeps the pay page routes anonymous', async () => {
    expect((await request(app).get(`${base}/${id}/payment-info`)).status).toBe(200);
    const verify = await request(app).post(`${base}/${id}/verify`).send({});
    expect(verify.status).toBe(400);
    expect(verify.body.code).toBe('TX_HASH_REQUIRED');
  });

  it('creates invoices only for the session account or a muxed address of it', async () => {
    const muxed = new MuxedAccount(new Account(seller, '0'), '42').accountId();

    const mismatch = await request(app).post(base).set('Authorization', sellerAuthorization(other))
      .send({ sellerPublicKey: muxed, amount: 1 });
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.code).toBe('SELLER_MISMATCH');

    const plain = await request(app).post(base).set('Authorization', sellerAuthorization(seller))
      .send({ sellerPublicKey: seller, amount: 1 });
    expect(plain.status).toBe(201);

    const { body, status } = await request(app).post(base).set('Authorization', sellerAuthorization(seller))
      .send({ sellerPublicKey: muxed, amount: 1 });
    expect(status).toBe(201);
    await request(app).get(`${base}/${body.data.invoice.id}/history`)
      .set('Authorization', sellerAuthorization(seller)).expect(200);
  });

  it('imports only rows that belong to the session seller', async () => {
    const exported = await request(app).get(`${base}/export`).set('Authorization', sellerAuthorization(seller));
    expect(exported.status).toBe(200);
    storage.clear();
    const foreign = await request(app).post(`${base}/import`).set('Authorization', sellerAuthorization(other))
      .send(exported.body);
    expect(foreign.status).toBe(403);
    expect(foreign.body.code).toBe('SELLER_MISMATCH');
    const own = await request(app).post(`${base}/import`).set('Authorization', sellerAuthorization(seller))
      .send(exported.body);
    expect(own.status).toBe(200);
    expect(own.body.data.imported).toBe(1);
  });
});

describe('other seller routes', () => {
  it('recurring subscriptions need a session', async () => {
    const anonymous = await request(app).get('/api/recurring/subscriptions').query({ sellerPublicKey: seller });
    expect(anonymous.status).toBe(401);
    const signedIn = await request(app).get('/api/recurring/subscriptions').set('Authorization', sellerAuthorization(seller));
    expect(signedIn.status).toBe(200);
  });

  it('email preferences need a session', async () => {
    expect((await request(app).get('/api/email/preferences').query({ sellerPublicKey: seller })).status).toBe(401);
    expect((await request(app).put('/api/email/preferences').send({ sellerPublicKey: seller, receiptOnPaid: true })).status).toBe(401);
    const saved = await request(app).put('/api/email/preferences')
      .set('Authorization', sellerAuthorization(seller)).send({ receiptOnPaid: false });
    expect(saved.status).toBe(200);
    const read = await request(app).get('/api/email/preferences').set('Authorization', sellerAuthorization(seller));
    expect(read.status).toBe(200);
    expect(read.body.data.receiptOnPaid).toBe(false);
  });

  it('the seller event stream needs a session token', async () => {
    const anonymous = await request(app).get('/api/events').query({ sellerPublicKey: seller });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.code).toBe('SESSION_REQUIRED');
    const invalid = await request(app).get('/api/events').query({ access_token: 'not.a.token' });
    expect(invalid.status).toBe(401);
    expect(sellerToken(seller)).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it('POST /api/anchors/:id/restore needs the owning seller session', async () => {
    const url = `/api/anchors/${id}/restore`;
    const anonymous = await request(app).post(url);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.code).toBe('SESSION_REQUIRED');

    const invalid = await request(app).post(url).set('Authorization', 'Bearer not.a.token');
    expect(invalid.status).toBe(401);
    expect(invalid.body.code).toBe('INVALID_SESSION');

    const foreign = await request(app).post(url).set('Authorization', sellerAuthorization(other));
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe('INVOICE_NOT_FOUND');

    const missing = await request(app)
      .post('/api/anchors/missing-invoice/restore')
      .set('Authorization', sellerAuthorization(seller));
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('INVOICE_NOT_FOUND');

    const owner = await request(app).post(url).set('Authorization', sellerAuthorization(seller));
    expect(owner.status).toBe(400);
    expect(owner.body.code).toBe('INVOICE_NOT_ANCHORED');
  });
});
