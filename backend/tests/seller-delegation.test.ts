import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { Keypair, WebAuth } from '@stellar/stellar-sdk';
import app from '../src/server-mvp';
import memoryStorage from '../src/storage/memory-storage';
import { issueSellerSession } from '../src/auth/seller-session';
import { loadAuthConfig, type AuthConfig } from '../src/services/wallet-session';
import { NETWORK_PASSPHRASE } from '../src/config/stellar';
import { resetSellerDelegateStore } from '../src/storage/seller-delegates';
import {
  SELLER_ROUTE_ROLES,
  matchSellerRoute,
  roleSatisfies,
} from '../src/auth/seller-roles';

vi.mock('../src/services/stellar.service', () => ({
  default: {
    getTransaction: vi.fn(),
  },
}));

const sellerA = Keypair.random().publicKey();
const sellerB = Keypair.random().publicKey();
const viewer = Keypair.random().publicKey();
const operator = Keypair.random().publicKey();
const manager = Keypair.random().publicKey();
const stranger = Keypair.random().publicKey();
const authConfig = loadAuthConfig({ NODE_ENV: 'test' }, NETWORK_PASSPHRASE) as AuthConfig;

function auth(account: string, actingFor?: string) {
  const { token } = issueSellerSession(account);
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (actingFor) headers['X-Acting-For'] = actingFor;
  return headers;
}

async function seedInvoice(sellerPublicKey: string, memo: string) {
  return memoryStorage.createInvoice({
    sellerPublicKey,
    amount: 4,
    assetCode: 'XLM',
    memo,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });
}

beforeEach(() => {
  memoryStorage.clear();
  resetSellerDelegateStore();
});

afterEach(() => {
  memoryStorage.clear();
  resetSellerDelegateStore();
});

describe('seller route role table', () => {
  it('declares a minimum role for every seller route class', () => {
    expect(matchSellerRoute('GET', '/api/invoices')?.role).toBe('viewer');
    expect(matchSellerRoute('GET', '/api/invoices/stats')?.role).toBe('viewer');
    expect(matchSellerRoute('GET', '/api/invoices/export')?.role).toBe('viewer');
    expect(matchSellerRoute('GET', '/api/invoices/abc/history')?.role).toBe('viewer');
    expect(matchSellerRoute('POST', '/api/invoices')?.role).toBe('operator');
    expect(matchSellerRoute('POST', '/api/invoices/abc/duplicate')?.role).toBe('operator');
    expect(matchSellerRoute('POST', '/api/invoices/abc/extend-expiry')?.role).toBe('operator');
    expect(matchSellerRoute('POST', '/api/invoices/abc/cancel')?.role).toBe('operator');
    expect(matchSellerRoute('POST', '/api/invoices/abc/send')?.role).toBe('operator');
    expect(matchSellerRoute('POST', '/api/invoices/abc/refund')?.role).toBe('manager');
    expect(matchSellerRoute('POST', '/api/invoices/abc/anchor')?.role).toBe('manager');
    expect(matchSellerRoute('POST', '/api/invoices/import')?.role).toBe('manager');
    expect(matchSellerRoute('POST', '/api/invoices/abc/uncollectible')?.role).toBe('manager');
    expect(matchSellerRoute('POST', '/api/seller/delegates')?.role).toBe('owner');
    expect(SELLER_ROUTE_ROLES.length).toBeGreaterThan(10);
    expect(roleSatisfies('manager', 'operator')).toBe(true);
    expect(roleSatisfies('viewer', 'operator')).toBe(false);
  });
});

describe('seller delegation', () => {
  async function grant(delegate: string, role: 'viewer' | 'operator' | 'manager', seller = sellerA) {
    await request(app)
      .post('/api/seller/delegates')
      .set(auth(seller))
      .send({ account: delegate, role })
      .expect(201);
  }

  it('lets the owner add, list, and remove delegates and rejects self-delegation', async () => {
    await request(app)
      .post('/api/seller/delegates')
      .set(auth(sellerA))
      .send({ account: sellerA, role: 'viewer' })
      .expect(400);

    await grant(viewer, 'viewer');
    const listed = await request(app).get('/api/seller/delegates').set(auth(sellerA)).expect(200);
    expect(listed.body.data).toEqual([
      expect.objectContaining({ account: viewer, role: 'viewer' }),
    ]);

    await request(app).delete(`/api/seller/delegates/${viewer}`).set(auth(sellerA)).expect(200);
    const empty = await request(app).get('/api/seller/delegates').set(auth(sellerA)).expect(200);
    expect(empty.body.data).toEqual([]);
  });

  it('forbids a delegate from adding further delegates', async () => {
    await grant(manager, 'manager');
    await request(app)
      .post('/api/seller/delegates')
      .set(auth(manager, sellerA))
      .send({ account: stranger, role: 'viewer' })
      .expect(403);
  });

  it('lists memberships for the session account', async () => {
    await grant(viewer, 'viewer');
    const memberships = await request(app)
      .get('/api/seller/memberships')
      .set(auth(viewer))
      .expect(200);
    expect(memberships.body.data).toEqual(
      expect.arrayContaining([
        { sellerAccount: viewer, role: 'owner' },
        { sellerAccount: sellerA, role: 'viewer' },
      ]),
    );
  });

  it('rejects an unknown acting-for pair with 403', async () => {
    await request(app)
      .get('/api/invoices')
      .query({ sellerPublicKey: sellerA })
      .set(auth(stranger, sellerA))
      .expect(403);
  });

  it('lets a viewer read lists, history, and exports but not write', async () => {
    const invoice = await seedInvoice(sellerA, 'VIEW-1');
    await grant(viewer, 'viewer');
    const headers = auth(viewer, sellerA);

    const list = await request(app).get('/api/invoices').set(headers).expect(200);
    expect(list.body.data.map((row: { id: string }) => row.id)).toContain(invoice.id);

    await request(app).get('/api/invoices/stats').set(headers).expect(200);
    await request(app).get(`/api/invoices/${invoice.id}/history`).set(headers).expect(200);
    await request(app).get('/api/invoices/export').set(headers).expect(200);

    await request(app)
      .post('/api/invoices')
      .set(headers)
      .send({ sellerPublicKey: sellerA, amount: 3, assetCode: 'XLM' })
      .expect(403);
    await request(app).post(`/api/invoices/${invoice.id}/cancel`).set(headers).send({}).expect(403);
    await request(app).post(`/api/invoices/${invoice.id}/duplicate`).set(headers).send({}).expect(403);
    await request(app)
      .post(`/api/invoices/${invoice.id}/uncollectible`)
      .set(headers)
      .send({})
      .expect(403);
  });

  it('lets an operator create, duplicate, extend, and void, and pays the owning seller', async () => {
    const invoice = await seedInvoice(sellerA, 'OP-1');
    await grant(operator, 'operator');
    const headers = auth(operator, sellerA);

    const created = await request(app)
      .post('/api/invoices')
      .set(headers)
      .send({ sellerPublicKey: operator, amount: 6, assetCode: 'XLM' })
      .expect(201);
    expect(created.body.data.invoice.sellerPublicKey).toBe(sellerA);

    const history = memoryStorage.getStatusHistory(created.body.data.invoice.id);
    expect(history[0]?.actor).toBe(operator);

    await request(app)
      .post(`/api/invoices/${invoice.id}/duplicate`)
      .set(headers)
      .send({ copyCustomerEmail: false })
      .expect(201);

    const later = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
    await request(app)
      .post(`/api/invoices/${invoice.id}/extend-expiry`)
      .set(headers)
      .send({ expiresAt: later })
      .expect(200);

    await request(app).post(`/api/invoices/${invoice.id}/cancel`).set(headers).send({}).expect(200);
    const voided = memoryStorage.getStatusHistory(invoice.id);
    expect(voided.some((row) => row.status === 'VOIDED' && row.actor === operator)).toBe(true);

    await request(app)
      .post(`/api/invoices/${invoice.id}/uncollectible`)
      .set(headers)
      .send({})
      .expect(403);
  });

  it('lets a manager mark uncollectible and import, and rejects a viewer for those writes', async () => {
    const invoice = await seedInvoice(sellerA, 'MGR-1');
    await grant(manager, 'manager');
    await grant(viewer, 'viewer');

    await request(app)
      .post(`/api/invoices/${invoice.id}/uncollectible`)
      .set(auth(manager, sellerA))
      .send({})
      .expect(200);

    await request(app)
      .post('/api/invoices/import')
      .query({ sellerPublicKey: sellerA })
      .set(auth(viewer, sellerA))
      .send([])
      .expect(403);

    await request(app)
      .post('/api/invoices/import')
      .set(auth(manager, sellerA))
      .send([])
      .expect(200);
  });

  it('takes effect on the next request after a delegate is removed', async () => {
    await seedInvoice(sellerA, 'REV-1');
    await grant(viewer, 'viewer');
    const headers = auth(viewer, sellerA);
    await request(app).get('/api/invoices').set(headers).expect(200);

    await request(app).delete(`/api/seller/delegates/${viewer}`).set(auth(sellerA)).expect(200);
    await request(app).get('/api/invoices').set(headers).expect(403);
  });

  it('never shows seller B invoices to a delegate acting for seller A', async () => {
    const invoiceA = await seedInvoice(sellerA, 'ISO-A');
    const invoiceB = await seedInvoice(sellerB, 'ISO-B');
    await grant(viewer, 'viewer', sellerA);
    await grant(viewer, 'viewer', sellerB);

    const listA = await request(app).get('/api/invoices').set(auth(viewer, sellerA)).expect(200);
    const idsA = listA.body.data.map((row: { id: string }) => row.id);
    expect(idsA).toContain(invoiceA.id);
    expect(idsA).not.toContain(invoiceB.id);

    await request(app)
      .get(`/api/invoices/${invoiceB.id}/history`)
      .set(auth(viewer, sellerA))
      .expect(403);
  });

  it('accepts a wallet-signed session for memberships and rejects a replayed challenge', async () => {
    const account = Keypair.random();
    const challengeResponse = await request(app)
      .get('/api/auth/challenge')
      .query({ account: account.publicKey() })
      .expect(200);
    const challenge = WebAuth.readChallengeTx(
      challengeResponse.body.transaction,
      authConfig.signer.publicKey(),
      NETWORK_PASSPHRASE,
      authConfig.domain,
      authConfig.domain,
    ).tx;
    challenge.sign(account);
    const signed = challenge.toXDR();

    const tokenResponse = await request(app)
      .post('/api/auth/token')
      .send({ transaction: signed })
      .expect(200);

    const memberships = await request(app)
      .get('/api/seller/memberships')
      .set({ Authorization: `Bearer ${tokenResponse.body.token}` })
      .expect(200);
    expect(memberships.body.data).toEqual([
      { sellerAccount: account.publicKey(), role: 'owner' },
    ]);

    await request(app)
      .post('/api/auth/token')
      .send({ transaction: signed })
      .expect(401);
  });

  it('does not rewrite history rows that name a removed delegate', async () => {
    await grant(operator, 'operator');
    const created = await request(app)
      .post('/api/invoices')
      .set(auth(operator, sellerA))
      .send({ sellerPublicKey: sellerA, amount: 2, assetCode: 'XLM' })
      .expect(201);

    await request(app).delete(`/api/seller/delegates/${operator}`).set(auth(sellerA)).expect(200);
    const history = memoryStorage.getStatusHistory(created.body.data.invoice.id);
    expect(history[0]?.actor).toBe(operator);
  });
});
