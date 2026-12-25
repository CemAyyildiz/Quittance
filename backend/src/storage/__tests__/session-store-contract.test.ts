import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getConfig } from '../../config/env';
import {
  MemorySessionStore, PostgresSessionStore, REFRESH_RACE_GRACE_MS, type NewSession, type SessionStore,
} from '../session-store';

type Fixture = { store: SessionStore; close?: () => Promise<void> };
const { invoiceTestDatabaseUrl: DB_URL, requireInvoiceTestDatabase } = getConfig();

function newSession(account = 'GACCOUNT', overrides: Partial<NewSession> = {}): NewSession {
  const now = Math.floor(Date.now() / 1000);
  return {
    tokenId: randomUUID(),
    familyId: randomUUID(),
    account,
    issuedAt: now,
    expiresAt: now + 900,
    refreshExpiresAt: now + 3600,
    refreshTokenHash: randomUUID(),
    ...overrides,
  };
}

function describeSessionStore(name: string, factory: () => Promise<Fixture> | Fixture) {
  describe(name, () => {
    let fixture: Fixture;
    beforeEach(async () => { fixture = await factory(); });
    afterEach(async () => { await fixture?.close?.(); });

    it('consumes a remembered nonce once and refuses unknown ones', async () => {
      const { store } = fixture;
      expect(await store.rememberNonce('n1', Date.now() + 60_000, 'client')).toBe('ok');
      expect(await store.consumeNonce('n1', Date.now())).toBe('ok');
      expect(await store.consumeNonce('n1', Date.now())).toBe('replayed');
      expect(await store.consumeNonce('n2', Date.now())).toBe('unknown');
    });

    it('limits open nonces per client', async () => {
      const { store } = fixture;
      for (let i = 0; i < 20; i += 1) {
        expect(await store.rememberNonce(`c${i}`, Date.now() + 60_000, 'busy-client')).toBe('ok');
      }
      expect(await store.rememberNonce('c-over', Date.now() + 60_000, 'busy-client')).toBe('client_limit');
      expect(await store.rememberNonce('other', Date.now() + 60_000, 'quiet-client')).toBe('ok');
    });

    it('revokes one session, an account, and reports active sessions', async () => {
      const { store } = fixture;
      const a = await store.createSession(newSession('GA'));
      const b = await store.createSession(newSession('GA'));
      const c = await store.createSession(newSession('GC'));
      expect((await store.listActiveSessions('GA', a.issuedAt)).map((s) => s.tokenId).sort())
        .toEqual([a.tokenId, b.tokenId].sort());
      expect(await store.revokeSession(a.tokenId)).toBe(true);
      expect((await store.getSession(a.tokenId))?.revoked).toBe(true);
      expect(await store.touchSession(a.tokenId, a.issuedAt + 5)).toBe(false);
      expect(await store.revokeAccount('GA')).toBe(1);
      expect((await store.getSession(b.tokenId))?.revoked).toBe(true);
      expect((await store.getSession(c.tokenId))?.revoked).toBe(false);
    });

    it('rotates a refresh token, tolerates a race and revokes on later reuse', async () => {
      const { store } = fixture;
      const first = newSession();
      await store.createSession(first);
      const now = Date.now();
      const next = { nextRefreshTokenHash: randomUUID(), nextTokenId: randomUUID(), issuedAt: first.issuedAt, expiresAt: first.expiresAt };
      const rotated = await store.rotateRefresh({ refreshTokenHash: first.refreshTokenHash, nowMs: now, ...next });
      expect(rotated.status).toBe('rotated');
      expect(await store.getSession(first.tokenId)).toBeUndefined();
      expect((await store.getSession(next.nextTokenId))?.familyId).toBe(first.familyId);

      const raced = await store.rotateRefresh({
        refreshTokenHash: first.refreshTokenHash, nowMs: now + 10,
        nextRefreshTokenHash: randomUUID(), nextTokenId: randomUUID(), issuedAt: first.issuedAt, expiresAt: first.expiresAt,
      });
      expect(raced.status).toBe('raced');

      const reused = await store.rotateRefresh({
        refreshTokenHash: first.refreshTokenHash, nowMs: now + REFRESH_RACE_GRACE_MS + 1_000,
        nextRefreshTokenHash: randomUUID(), nextTokenId: randomUUID(), issuedAt: first.issuedAt, expiresAt: first.expiresAt,
      });
      expect(reused.status).toBe('reused');
      expect((await store.getSession(next.nextTokenId))?.revoked).toBe(true);
    });

    it('prunes expired nonces and sessions', async () => {
      const { store } = fixture;
      const past = Math.floor(Date.now() / 1000) - 10;
      await store.rememberNonce('old', Date.now() - 1_000, 'client');
      const expired = await store.createSession(newSession('GOLD', { refreshExpiresAt: past, expiresAt: past, issuedAt: past - 100 }));
      expect(await store.prune(Date.now(), 100)).toBeGreaterThanOrEqual(1);
      expect(await store.getSession(expired.tokenId)).toBeUndefined();
    });
  });
}

describeSessionStore('Memory session store', () => ({ store: new MemorySessionStore() }));

if (DB_URL) {
  describeSessionStore('Postgres session store', async () => {
    const schema = 'session_contract_' + randomUUID().replaceAll('-', '');
    const admin = new Pool({ connectionString: DB_URL, connectionTimeoutMillis: 3_000 });
    const db = new Pool({ connectionString: DB_URL, options: '-c search_path=' + schema, connectionTimeoutMillis: 3_000 });
    const close = async () => {
      await db.end();
      try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      finally { await admin.end(); }
    };
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await db.query(readFileSync(resolve(__dirname, '../../../../db/schema.sql'), 'utf8'));
      return { store: new PostgresSessionStore(db), close };
    } catch (error) {
      await close();
      throw error;
    }
  });
} else if (requireInvoiceTestDatabase) {
  throw new Error('INVOICE_TEST_DATABASE_URL is required for Postgres contract tests.');
}
