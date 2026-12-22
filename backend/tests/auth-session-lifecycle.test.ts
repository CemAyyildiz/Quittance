/**
 * Seller session lifecycle: challenge replay, logout, refresh rotation.
 *
 * The same behavioural suite runs against memory storage by default and against
 * Postgres when DATABASE_URL is set.
 */

import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/server-mvp';
import { clearRateLimitStore } from '../src/middleware/rate-limit-stub';
import { hashRefreshToken } from '../src/services/auth.service';
import { pool } from '../src/config/database';
import {
  MemorySessionStore,
  PostgresSessionStore,
  resetSessionStore,
  setSessionStore,
  type SessionStore,
} from '../src/storage/session-store';

async function signIn(client = Keypair.random()) {
  const challenge = await request(app)
    .get('/api/auth/challenge')
    .query({ account: client.publicKey() })
    .expect(200);
  const tx = TransactionBuilder.fromXDR(
    challenge.body.transaction,
    challenge.body.network_passphrase,
  );
  tx.sign(client);
  const signed = tx.toXDR();
  const response = await request(app)
    .post('/api/auth/token')
    .send({ transaction: signed })
    .expect(200);
  return { client, signed, ...response.body as { token: string; refreshToken: string; expiresAt: number } };
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

function runLifecycleSuite(name: string, createStore: () => Promise<SessionStore> | SessionStore) {
  describe(name, () => {
    beforeEach(async () => {
      clearRateLimitStore();
      resetSessionStore();
      setSessionStore(await createStore());
    });

    afterEach(() => {
      resetSessionStore();
    });

    it('rejects a second exchange of the same challenge nonce', async () => {
      const session = await signIn();
      await request(app)
        .get('/api/auth/session')
        .set(auth(session.token))
        .expect(200, { account: session.client.publicKey() });

      await request(app)
        .post('/api/auth/token')
        .send({ transaction: session.signed })
        .expect(401, { code: 'CHALLENGE_REPLAYED' });
    });

    it('revokes the current session on logout', async () => {
      const session = await signIn();
      await request(app).post('/api/auth/logout').set(auth(session.token)).expect(200);
      await request(app)
        .get('/api/auth/session')
        .set(auth(session.token))
        .expect(401, { code: 'SESSION_REVOKED' });
    });

    it('revokes every session of the account on logout-all', async () => {
      const client = Keypair.random();
      const first = await signIn(client);
      const second = await signIn(client);
      await request(app).post('/api/auth/logout-all').set(auth(first.token)).expect(200);
      await request(app).get('/api/auth/session').set(auth(first.token)).expect(401);
      await request(app).get('/api/auth/session').set(auth(second.token)).expect(401);
    });

    it('rotates refresh tokens and rejects the previous access token', async () => {
      const session = await signIn();
      const refreshed = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(200);

      expect(refreshed.body.refreshToken).not.toBe(session.refreshToken);
      expect(refreshed.body.token).not.toBe(session.token);

      await request(app)
        .get('/api/auth/session')
        .set(auth(session.token))
        .expect(401, { code: 'SESSION_REVOKED' });
      await request(app)
        .get('/api/auth/session')
        .set(auth(refreshed.body.token))
        .expect(200, { account: session.client.publicKey() });
    });

    it('lets exactly one racing refresh succeed', async () => {
      const session = await signIn();
      const [first, second] = await Promise.all([
        request(app).post('/api/auth/refresh').send({ refreshToken: session.refreshToken }),
        request(app).post('/api/auth/refresh').send({ refreshToken: session.refreshToken }),
      ]);
      const statuses = [first.status, second.status].sort();
      expect(statuses).toEqual([200, 401]);
      const winner = first.status === 200 ? first : second;
      await request(app)
        .get('/api/auth/session')
        .set(auth(winner.body.token))
        .expect(200);
    });

    it('revokes the session family when an invalidated refresh token is reused', async () => {
      const session = await signIn();
      const refreshed = await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(200);

      await new Promise((resolve) => setTimeout(resolve, 2100));

      await request(app)
        .post('/api/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(401, { code: 'REFRESH_REUSED' });
      await request(app)
        .get('/api/auth/session')
        .set(auth(refreshed.body.token))
        .expect(401, { code: 'SESSION_REVOKED' });
    });

    it('lists active sessions without token material', async () => {
      const session = await signIn();
      const listed = await request(app)
        .get('/api/auth/sessions')
        .set(auth(session.token))
        .expect(200);

      expect(listed.body.sessions).toHaveLength(1);
      expect(listed.body.sessions[0].current).toBe(true);
      const serialized = JSON.stringify(listed.body);
      expect(serialized).not.toContain(session.token);
      expect(serialized).not.toContain(session.refreshToken);
      expect(serialized).not.toContain(hashRefreshToken(session.refreshToken));
    });

    it('stops a revoked session on the next request', async () => {
      const session = await signIn();
      await request(app).get('/api/auth/session').set(auth(session.token)).expect(200);
      await request(app).post('/api/auth/logout').set(auth(session.token)).expect(200);
      await request(app)
        .get('/api/auth/session')
        .set(auth(session.token))
        .expect(401, { code: 'SESSION_REVOKED' });
    });
  });
}

runLifecycleSuite('seller session lifecycle (memory)', () => new MemorySessionStore());

describe('seller session lifecycle (postgres)', () => {
  const skipTests = !process.env.DATABASE_URL;

  it('skips when DATABASE_URL is unset', () => {
    if (!skipTests) return;
    console.log('Skipping Postgres session tests: DATABASE_URL not set');
  });

  if (!skipTests) {
    beforeEach(async () => {
      const store = new PostgresSessionStore();
      await store.prune(Date.now() + 1, 10_000);
      await pool.query('DELETE FROM seller_sessions');
      await pool.query('DELETE FROM seller_auth_nonces');
    });

    runLifecycleSuite('postgres behavioural suite', () => new PostgresSessionStore());
  }
});

describe('session store bounds and restart', () => {
  it('keeps the nonce store bounded under a flood of unexchanged challenges', async () => {
    const store = new MemorySessionStore(2);
    expect(await store.rememberNonce('a', Date.now() + 60_000)).toBe(true);
    expect(await store.rememberNonce('b', Date.now() + 60_000)).toBe(true);
    expect(await store.rememberNonce('c', Date.now() + 60_000)).toBe(false);
  });

  it('invalidates memory sessions after the process store is replaced', async () => {
    clearRateLimitStore();
    resetSessionStore();
    setSessionStore(new MemorySessionStore());
    const session = await signIn();
    setSessionStore(new MemorySessionStore());
    await request(app)
      .get('/api/auth/session')
      .set(auth(session.token))
      .expect(401, { code: 'SESSION_REVOKED' });
  });
});
