/**
 * Seller delegation with scoped roles (issue #1209). Every role route needs
 * a seller session; a delegate acts for a seller with X-Acting-For.
 */
import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import app from '../src/server-mvp';
import storage from '../src/storage/memory-storage';
import { clearRateLimitStore } from '../src/middleware/rate-limit-stub';
import { MemorySellerDelegateStore, setSellerDelegateStore } from '../src/storage/seller-delegates';
import { requiredRole } from '../src/auth/seller-roles';
import { sellerAuthorization } from './seller-session-fixture';

let seller: string;
let otherSeller: string;
let viewer: string;
let operator: string;
let manager: string;
let stranger: string;

function as(account: string, actingFor?: string) {
  return {
    Authorization: sellerAuthorization(account),
    ...(actingFor ? { 'X-Acting-For': actingFor } : {}),
  };
}

async function grant(delegate: string, role: string) {
  await request(app).post('/api/seller/delegates').set(as(seller)).send({ account: delegate, role }).expect(201);
}

beforeEach(async () => {
  clearRateLimitStore();
  storage.clear();
  setSellerDelegateStore(new MemorySellerDelegateStore());
  [seller, otherSeller, viewer, operator, manager, stranger] =
    Array.from({ length: 6 }, () => Keypair.random().publicKey());
  storage.createInvoice({
    id: 'deleg-a', sellerPublicKey: seller, amount: 1, memo: 'DELEGA',
    customerName: 'Customer', customerEmail: 'customer@example.test',
  });
  storage.createInvoice({ id: 'deleg-b', sellerPublicKey: otherSeller, amount: 1, memo: 'DELEGB' });
  await grant(viewer, 'viewer');
  await grant(operator, 'operator');
  await grant(manager, 'manager');
});

describe('delegate management', () => {
  it('lists, changes and revokes delegates for the owner only', async () => {
    const listed = await request(app).get('/api/seller/delegates').set(as(seller)).expect(200);
    expect(listed.body.data.map((row: { account: string }) => row.account)).toEqual([viewer, operator, manager]);

    const asDelegate = await request(app).get('/api/seller/delegates').set(as(manager, seller)).expect(403);
    expect(asDelegate.body.code).toBe('DELEGATE_NOT_ALLOWED');
    await request(app).post('/api/seller/delegates').set(as(manager, seller))
      .send({ account: stranger, role: 'manager' }).expect(403);

    await request(app).post('/api/seller/delegates').set(as(seller)).send({ account: seller, role: 'viewer' }).expect(400);
    await request(app).post('/api/seller/delegates').set(as(seller)).send({ account: stranger, role: 'owner' }).expect(400);

    await request(app).delete(`/api/seller/delegates/${viewer}`).set(as(seller)).expect(200);
    await request(app).delete(`/api/seller/delegates/${viewer}`).set(as(seller)).expect(404);
    const refused = await request(app).get('/api/invoices').set(as(viewer, seller)).expect(403);
    expect(refused.body.code).toBe('NOT_DELEGATED');
  });

  it('shows the session account its memberships', async () => {
    const memberships = await request(app).get('/api/seller/memberships').set(as(operator)).expect(200);
    expect(memberships.body.data).toEqual([
      { sellerAccount: operator, role: 'owner' },
      { sellerAccount: seller, role: 'operator' },
    ]);
  });

  it('requires a session on every role route', async () => {
    const missing = await request(app).get('/api/invoices').set('X-Acting-For', seller).expect(401);
    expect(missing.body.code).toBe('SESSION_REQUIRED');
    await request(app).get('/api/seller/delegates').expect(401);
    await request(app).get('/api/seller/memberships').expect(401);
  });
});

describe('acting for a seller', () => {
  it('lets a viewer read but not change the seller invoices', async () => {
    const list = await request(app).get('/api/invoices').set(as(viewer, seller)).expect(200);
    expect(list.body.data.map((invoice: { id: string }) => invoice.id)).toEqual(['deleg-a']);
    await request(app).get('/api/invoices/deleg-a/history').set(as(viewer, seller)).expect(200);

    const create = await request(app).post('/api/invoices').set(as(viewer, seller))
      .send({ sellerPublicKey: seller, amount: 1, assetCode: 'XLM' }).expect(403);
    expect(create.body.code).toBe('ROLE_FORBIDDEN');
    await request(app).post('/api/invoices/deleg-a/cancel').set(as(viewer, seller)).expect(403);
  });

  it('lets an operator void but not refund, and records the delegate', async () => {
    await request(app).post('/api/invoices/deleg-a/cancel').set(as(operator, seller)).expect(200);
    const history = await request(app).get('/api/invoices/deleg-a/history').set(as(seller)).expect(200);
    expect(history.body.data.at(-1)).toMatchObject({ status: 'VOIDED', actor: operator });

    const refund = await request(app).post('/api/invoices/deleg-a/refund').set(as(operator, seller)).send({}).expect(403);
    expect(refund.body.code).toBe('ROLE_FORBIDDEN');
  });

  it('keeps delegates inside the delegating seller', async () => {
    await request(app).post('/api/invoices/deleg-b/cancel').set(as(manager, seller)).expect(404);
    const foreign = await request(app).get('/api/invoices').set(as(manager, otherSeller)).expect(403);
    expect(foreign.body.code).toBe('NOT_DELEGATED');
    await request(app).get('/api/invoices').set(as(stranger, seller)).expect(403);
    await request(app).get('/api/invoices').set(as(manager, 'not-a-key')).expect(403);
  });

  it('keeps owner-only routes from delegates', async () => {
    expect(requiredRole('GET', '/api/email/preferences')).toBe('owner');
    const prefs = await request(app).get('/api/email/preferences').set(as(manager, seller));
    expect(prefs.status).toBe(403);
  });

  it('shows the seller view of an invoice to a delegate and the public view otherwise', async () => {
    const delegated = await request(app).get('/api/invoices/deleg-a').set(as(viewer, seller)).expect(200);
    expect(delegated.body.data.customerEmail).toBe('customer@example.test');
    const refused = await request(app).get('/api/invoices/deleg-a').set(as(stranger, seller)).expect(200);
    expect(refused.body.data.customerEmail).toBeUndefined();
    const anonymous = await request(app).get('/api/invoices/deleg-a').expect(200);
    expect(anonymous.body.data.customerEmail).toBeUndefined();
  });

  it('acts as the seller itself without the header', async () => {
    const own = await request(app).get('/api/invoices').set(as(manager)).expect(200);
    expect(own.body.data).toEqual([]);
  });
});
