/**
 * Seller session lifecycle over HTTP: challenge replay, logout, refresh
 * rotation, revocation on seller routes and the per-client challenge budget.
 * The store itself is also covered against Postgres in
 * src/storage/__tests__/session-store-contract.test.ts.
 */
import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/server-mvp';
import { clearRateLimitStore } from '../src/middleware/rate-limit-stub';
import { challengeClientKey } from '../src/routes/seller-auth';
import { UNFUNDED_ACCOUNT } from '../src/services/auth.service';
import stellarService from '../src/services/stellar.service';
import { MAX_NONCES_PER_CLIENT, MemorySessionStore, resetSessionStore, setSessionStore } from '../src/storage/session-store';

async function signIn(client = Keypair.random()) {
  const challenge = await request(app).get('/api/auth/challenge')
    .query({ account: client.publicKey() }).expect(200);
  const tx = TransactionBuilder.fromXDR(challenge.body.transaction, challenge.body.network_passphrase);
  tx.sign(client);
  const signed = tx.toXDR();
  const response = await request(app).post('/api/auth/token').send({ transaction: signed }).expect(200);
  return { client, signed, ...(response.body as { token: string; refreshToken: string; expiresAt: number }) };
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function sessionCode(token: string) {
  const response = await request(app).get('/api/auth/session').set(auth(token));
  return response.status === 200 ? 'OK' : response.body.code;
}

describe('seller session lifecycle', () => {
  beforeEach(() => {
    clearRateLimitStore();
    setSessionStore(new MemorySessionStore());
    vi.spyOn(stellarService, 'loadAccountAuthState').mockResolvedValue(UNFUNDED_ACCOUNT);
  });
  afterEach(() => {
    vi.useRealTimers();
    resetSessionStore();
  });

  it('accepts a challenge once', async () => {
    const session = await signIn();
    expect(await sessionCode(session.token)).toBe('OK');
    const replay = await request(app).post('/api/auth/token').send({ transaction: session.signed }).expect(401);
    expect(replay.body.code).toBe('CHALLENGE_ALREADY_USED');
  });

  it('refuses a challenge the server did not hand out to this store', async () => {
    const client = Keypair.random();
    const challenge = await request(app).get('/api/auth/challenge')
      .query({ account: client.publicKey() }).expect(200);
    setSessionStore(new MemorySessionStore());
    const tx = TransactionBuilder.fromXDR(challenge.body.transaction, challenge.body.network_passphrase);
    tx.sign(client);
    const response = await request(app).post('/api/auth/token').send({ transaction: tx.toXDR() }).expect(401);
    expect(response.body.code).toBe('INVALID_CHALLENGE');
  });

  it('revokes the current session on logout', async () => {
    const session = await signIn();
    await request(app).post('/api/auth/logout').set(auth(session.token)).expect(200, /"ok":true/);
    expect(await sessionCode(session.token)).toBe('SESSION_REVOKED');
  });

  it('revokes every session of the account on logout-all', async () => {
    const client = Keypair.random();
    const first = await signIn(client);
    const second = await signIn(client);
    const other = await signIn();
    const response = await request(app).post('/api/auth/logout-all').set(auth(first.token)).expect(200);
    expect(response.body.revoked).toBe(2);
    expect(await sessionCode(first.token)).toBe('SESSION_REVOKED');
    expect(await sessionCode(second.token)).toBe('SESSION_REVOKED');
    expect(await sessionCode(other.token)).toBe('OK');
  });

  it('rotates refresh tokens and stops the previous access token', async () => {
    const session = await signIn();
    const refreshed = await request(app).post('/api/auth/refresh')
      .send({ refreshToken: session.refreshToken }).expect(200);
    expect(refreshed.body.refreshToken).not.toBe(session.refreshToken);
    expect(refreshed.body.token).not.toBe(session.token);
    expect(await sessionCode(session.token)).toBe('SESSION_REVOKED');
    expect(await sessionCode(refreshed.body.token)).toBe('OK');
  });

  it('lets exactly one of two racing refreshes succeed', async () => {
    const session = await signIn();
    const [first, second] = await Promise.all([
      request(app).post('/api/auth/refresh').send({ refreshToken: session.refreshToken }),
      request(app).post('/api/auth/refresh').send({ refreshToken: session.refreshToken }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 401]);
    const winner = first.status === 200 ? first : second;
    expect(await sessionCode(winner.body.token)).toBe('OK');
  });

  it('revokes the session when an old refresh token is used again', async () => {
    const session = await signIn();
    const refreshed = await request(app).post('/api/auth/refresh')
      .send({ refreshToken: session.refreshToken }).expect(200);
    // Past the race grace period.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 3_000);
    const reused = await request(app).post('/api/auth/refresh')
      .send({ refreshToken: session.refreshToken }).expect(401);
    expect(reused.body.code).toBe('REFRESH_REUSED');
    vi.useRealTimers();
    expect(await sessionCode(refreshed.body.token)).toBe('SESSION_REVOKED');
    const again = await request(app).post('/api/auth/refresh')
      .send({ refreshToken: refreshed.body.refreshToken }).expect(401);
    expect(again.body.code).toBe('INVALID_REFRESH');
  });

  it('lists active sessions without token material', async () => {
    const session = await signIn();
    const listed = await request(app).get('/api/auth/sessions').set(auth(session.token)).expect(200);
    expect(listed.body.sessions).toHaveLength(1);
    expect(listed.body.sessions[0].current).toBe(true);
    const serialized = JSON.stringify(listed.body);
    expect(serialized).not.toContain(session.token);
    expect(serialized).not.toContain(session.refreshToken);
  });

  it('stops a revoked session on seller routes and the seller event stream', async () => {
    const session = await signIn();
    await request(app).get('/api/invoices').set(auth(session.token)).expect(200);
    await request(app).post('/api/auth/logout').set(auth(session.token)).expect(200);
    const listing = await request(app).get('/api/invoices').set(auth(session.token)).expect(401);
    expect(listing.body.code).toBe('SESSION_REVOKED');
    await request(app).get('/api/events').query({ access_token: session.token }).expect(401);
  });

  it('caps open challenges per client address', async () => {
    const store = new MemorySessionStore();
    for (let i = 0; i < MAX_NONCES_PER_CLIENT; i += 1) {
      expect(await store.rememberNonce(`n${i}`, Date.now() + 60_000, '203.0.113.7')).toBe('ok');
    }
    expect(await store.rememberNonce('over', Date.now() + 60_000, '203.0.113.7')).toBe('client_limit');
    expect(await store.rememberNonce('other', Date.now() + 60_000, '198.51.100.2')).toBe('ok');

    setSessionStore(new MemorySessionStore(10_000, 3));
    const account = Keypair.random().publicKey();
    for (let i = 0; i < 3; i += 1) {
      await request(app).get('/api/auth/challenge').query({ account }).expect(200);
    }
    const over = await request(app).get('/api/auth/challenge').query({ account }).expect(429);
    expect(over.body.code).toBe('TOO_MANY_CHALLENGES');
  });

  it('frees the budget when open challenges expire', async () => {
    const store = new MemorySessionStore(10_000, 1);
    expect(await store.rememberNonce('a', Date.now() + 1_000, 'x')).toBe('ok');
    expect(await store.rememberNonce('b', Date.now() + 1_000, 'x')).toBe('client_limit');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2_000);
    expect(await store.rememberNonce('c', Date.now() + 1_000, 'x')).toBe('ok');
  });

  it('keeps the global nonce store bounded', async () => {
    const store = new MemorySessionStore(2, 10);
    expect(await store.rememberNonce('a', Date.now() + 60_000, 'x')).toBe('ok');
    expect(await store.rememberNonce('b', Date.now() + 60_000, 'y')).toBe('ok');
    expect(await store.rememberNonce('c', Date.now() + 60_000, 'z')).toBe('busy');
  });

  it('counts IPv6 clients by /64 prefix', () => {
    expect(challengeClientKey('2001:db8:1:2:aaaa::1')).toBe(challengeClientKey('2001:db8:1:2:bbbb:cccc:dddd:eeee'));
    expect(challengeClientKey('2001:db8:1:2::1')).not.toBe(challengeClientKey('2001:db8:1:3::1'));
    expect(challengeClientKey('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(challengeClientKey(undefined)).toBe('unknown');
  });
});
