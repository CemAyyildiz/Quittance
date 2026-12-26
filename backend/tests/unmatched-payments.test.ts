import { Keypair } from '@stellar/stellar-sdk';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import app from '../src/server-mvp';
import storage from '../src/storage/memory-storage';
import { sellerAuthorization } from './seller-session-fixture';

const seller = Keypair.random().publicKey();
const otherSeller = Keypair.random().publicKey();

beforeEach(() => storage.clear());

describe('unmatched payment routes', () => {
  it('requires a seller session and never exposes another seller entries', async () => {
    storage.recordUnmatchedPayment({ sellerPublicKey: seller, txHash: 'a'.repeat(64), ledger: 1, payerPublicKey: Keypair.random().publicKey(), assetCode: 'XLM', amount: '1', reason: 'unknown-memo' });
    expect((await request(app).get('/api/unmatched-payments')).status).toBe(401);
    const owner = await request(app).get('/api/unmatched-payments').set('Authorization', sellerAuthorization(seller));
    expect(owner.status).toBe(200);
    expect(owner.body.data.items).toHaveLength(1);
    const other = await request(app).get('/api/unmatched-payments').set('Authorization', sellerAuthorization(otherSeller));
    expect(other.body.data.items).toEqual([]);
  });

  it('requires a note to dismiss and resolves the entry once', async () => {
    const entry = storage.recordUnmatchedPayment({ sellerPublicKey: seller, txHash: 'b'.repeat(64), ledger: 2, payerPublicKey: Keypair.random().publicKey(), assetCode: 'XLM', amount: '1', reason: 'invoice-closed' });
    const url = `/api/unmatched-payments/${entry.id}/resolve`;
    const auth = { Authorization: sellerAuthorization(seller) };
    const invalid = await request(app).post(url).set(auth).send({ action: 'dismiss' });
    expect(invalid.status).toBe(400);
    const resolved = await request(app).post(url).set(auth).send({ action: 'dismiss', note: 'Duplicate client transfer' });
    expect(resolved.status).toBe(200);
    expect(resolved.body.data).toMatchObject({ status: 'dismissed', resolutionNote: 'Duplicate client transfer' });
    expect((await request(app).post(url).set(auth).send({ action: 'dismiss', note: 'again' })).status).toBe(409);
  });
});
