import { Keypair, MuxedAccount, Account } from '@stellar/stellar-sdk';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import app from '../src/server-mvp';
import storage from '../src/storage/memory-storage';
import { sellerAuthorization } from './seller-session-fixture';

const seller = Keypair.random().publicKey();
const other = Keypair.random().publicKey();
const base = '/api/invoices';
const id = 'seller-authorization';

beforeEach(() => {
  storage.clear();
  storage.createInvoice({
    id, sellerPublicKey: seller, amount: 1, memo: 'SESSION',
    customerName: 'Private customer', customerEmail: 'customer@example.test',
  });
});

describe('seller-scoped routes', () => {
  it.each([
    ['get', '/history'], ['get', '/proof-digest'],
    ['post', '/cancel'], ['post', '/duplicate'], ['post', '/uncollectible'],
    ['post', '/extend-expiry'], ['post', '/refund'], ['post', '/partial-payment'],
    ['post', '/anchor/prepare'], ['post', '/anchor'], ['post', '/send'],
  ] as const)('%s %s requires the owner session before reading input or mutating', async (verb, suffix) => {
    const url = `${base}/${id}${suffix}`;
    await request(app)[verb](url).query({ sellerPublicKey: seller })
      .expect(401, { code: 'SESSION_REQUIRED' });
    await request(app)[verb](url).query({ sellerPublicKey: seller })
      .set('Authorization', sellerAuthorization(other))
      .expect(404, { success: false, code: 'INVOICE_NOT_FOUND', error: 'Invoice not found' });
    const response = await request(app)[verb](url).set('Authorization', sellerAuthorization(seller));
    expect([401, 403, 404, 500]).not.toContain(response.status);
  });

  it.each([
    ['get', ''], ['get', '/stats'], ['get', '/export'], ['get', '/export.csv'],
    ['get', '/csv'], ['post', '/import'], ['post', ''],
  ] as const)('%s %s requires a session', async (verb, suffix) => {
    await request(app)[verb](base + suffix).expect(401, { code: 'SESSION_REQUIRED' });
  });

  it('uses the session account for listings and returns public fields to unauthenticated payers', async () => {
    const makeRequest = () => request(app).get(`${base}/${id}`).query({ sellerPublicKey: seller });
    const [publicInvoice, ownerInvoice, otherInvoice, invoices] = await Promise.all([
      makeRequest().expect(200),
      makeRequest().set('Authorization', sellerAuthorization(seller)).expect(200),
      makeRequest().set('Authorization', sellerAuthorization(other)).expect(200),
      request(app).get(base).query({ sellerPublicKey: other })
        .set('Authorization', sellerAuthorization(seller)).expect(200),
    ]);
    expect(publicInvoice.body.data.customerEmail).toBeUndefined();
    expect(otherInvoice.body.data.customerEmail).toBeUndefined();
    expect(ownerInvoice.body.data.customerEmail).toBe('customer@example.test');
    expect(invoices.body.data.map((invoice: { id: string }) => invoice.id)).toEqual([id]);
  });

  it('allows a muxed destination only when its base account is authenticated', async () => {
    const muxed = new MuxedAccount(new Account(seller, '0'), '42').accountId();
    await request(app).post(base).set('Authorization', sellerAuthorization(other))
      .send({ sellerPublicKey: muxed, amount: 1 }).expect(403);
    const { body } = await request(app).post(base).set('Authorization', sellerAuthorization(seller))
      .send({ sellerPublicKey: muxed, amount: 1 }).expect(201);
    await request(app).get(`${base}/${body.data.invoice.id}/history`)
      .set('Authorization', sellerAuthorization(seller)).expect(200);
  });
});
