/**
 * Session and challenge-nonce storage for seller authentication.
 *
 * Memory storage is process-local and disappears on restart. Postgres storage
 * is selected the same way invoice storage is: when DATABASE_URL is set.
 */

import { pool } from '../config/database';

export const MAX_NONCE_ENTRIES = 10_000;
export const SESSION_SWEEP_INTERVAL_MS = 60_000;
export const SESSION_SWEEP_BATCH = 500;
/** Concurrent refresh of the same token is a race, not a later reuse. */
export const REFRESH_RACE_GRACE_MS = 2_000;

export interface SessionRecord {
  tokenId: string;
  familyId: string;
  account: string;
  issuedAt: number;
  expiresAt: number;
  refreshExpiresAt: number;
  lastSeen: number;
  revoked: boolean;
}

export interface NewSession {
  tokenId: string;
  familyId: string;
  account: string;
  issuedAt: number;
  expiresAt: number;
  refreshExpiresAt: number;
  refreshTokenHash: string;
}

export type ConsumeNonceResult = 'ok' | 'replayed' | 'unknown';
export type RotateRefreshResult =
  | { status: 'rotated'; session: SessionRecord }
  | { status: 'raced' }
  | { status: 'reused'; familyId: string }
  | { status: 'invalid' };

export interface SessionStore {
  rememberNonce(nonceId: string, expiresAtMs: number): Promise<boolean>;
  consumeNonce(nonceId: string, nowMs: number): Promise<ConsumeNonceResult>;
  createSession(session: NewSession): Promise<SessionRecord>;
  getSession(tokenId: string): Promise<SessionRecord | undefined>;
  touchSession(tokenId: string, lastSeen: number): Promise<boolean>;
  revokeSession(tokenId: string): Promise<boolean>;
  revokeAccount(account: string): Promise<number>;
  revokeFamily(familyId: string): Promise<number>;
  listActiveSessions(account: string, now: number): Promise<SessionRecord[]>;
  rotateRefresh(input: {
    refreshTokenHash: string;
    nextRefreshTokenHash: string;
    nextTokenId: string;
    issuedAt: number;
    expiresAt: number;
    nowMs: number;
  }): Promise<RotateRefreshResult>;
  prune(nowMs: number, limit: number): Promise<number>;
}

interface NonceEntry {
  expiresAtMs: number;
  consumed: boolean;
}

interface MemorySession extends SessionRecord {
  refreshExpiresAt: number;
  refreshTokenHash: string;
  previousRefreshTokenHash?: string;
  rotatedAtMs?: number;
}

class Mutex {
  private tail: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

function toRecord(session: MemorySession): SessionRecord {
  return {
    tokenId: session.tokenId,
    familyId: session.familyId,
    account: session.account,
    issuedAt: session.issuedAt,
    expiresAt: session.expiresAt,
    refreshExpiresAt: session.refreshExpiresAt,
    lastSeen: session.lastSeen,
    revoked: session.revoked,
  };
}

export class MemorySessionStore implements SessionStore {
  private readonly nonces = new Map<string, NonceEntry>();
  private readonly sessions = new Map<string, MemorySession>();
  private readonly refreshIndex = new Map<string, string>();
  private readonly previousRefreshIndex = new Map<string, string>();
  private readonly mutex = new Mutex();

  constructor(private readonly maxNonces = MAX_NONCE_ENTRIES) {}

  rememberNonce(nonceId: string, expiresAtMs: number): Promise<boolean> {
    return this.mutex.run(() => {
      this.dropExpiredNonces(Date.now());
      if (this.nonces.size >= this.maxNonces && !this.nonces.has(nonceId)) {
        return false;
      }
      this.nonces.set(nonceId, { expiresAtMs, consumed: false });
      return true;
    });
  }

  consumeNonce(nonceId: string, nowMs: number): Promise<ConsumeNonceResult> {
    return this.mutex.run(() => {
      const entry = this.nonces.get(nonceId);
      if (!entry || entry.expiresAtMs <= nowMs) return 'unknown';
      if (entry.consumed) return 'replayed';
      entry.consumed = true;
      return 'ok';
    });
  }

  createSession(session: NewSession): Promise<SessionRecord> {
    return this.mutex.run(() => {
      const record: MemorySession = {
        tokenId: session.tokenId,
        familyId: session.familyId,
        account: session.account,
        issuedAt: session.issuedAt,
        expiresAt: session.expiresAt,
        lastSeen: session.issuedAt,
        revoked: false,
        refreshExpiresAt: session.refreshExpiresAt,
        refreshTokenHash: session.refreshTokenHash,
      };
      this.sessions.set(record.tokenId, record);
      this.refreshIndex.set(record.refreshTokenHash, record.tokenId);
      return toRecord(record);
    });
  }

  getSession(tokenId: string): Promise<SessionRecord | undefined> {
    const session = this.sessions.get(tokenId);
    return Promise.resolve(session ? toRecord(session) : undefined);
  }

  touchSession(tokenId: string, lastSeen: number): Promise<boolean> {
    return this.mutex.run(() => {
      const session = this.sessions.get(tokenId);
      if (!session || session.revoked) return false;
      session.lastSeen = lastSeen;
      return true;
    });
  }

  revokeSession(tokenId: string): Promise<boolean> {
    return this.mutex.run(() => {
      const session = this.sessions.get(tokenId);
      if (!session || session.revoked) return false;
      session.revoked = true;
      return true;
    });
  }

  revokeAccount(account: string): Promise<number> {
    return this.mutex.run(() => {
      let count = 0;
      for (const session of this.sessions.values()) {
        if (session.account === account && !session.revoked) {
          session.revoked = true;
          count += 1;
        }
      }
      return count;
    });
  }

  revokeFamily(familyId: string): Promise<number> {
    return this.mutex.run(() => this.revokeFamilyLocked(familyId));
  }

  listActiveSessions(account: string, now: number): Promise<SessionRecord[]> {
    const active: SessionRecord[] = [];
    for (const session of this.sessions.values()) {
      if (
        session.account === account &&
        !session.revoked &&
        session.refreshExpiresAt > now
      ) {
        active.push(toRecord(session));
      }
    }
    return Promise.resolve(active);
  }

  rotateRefresh(input: {
    refreshTokenHash: string;
    nextRefreshTokenHash: string;
    nextTokenId: string;
    issuedAt: number;
    expiresAt: number;
    nowMs: number;
  }): Promise<RotateRefreshResult> {
    return this.mutex.run(() => {
      const currentId = this.refreshIndex.get(input.refreshTokenHash);
      if (currentId) {
        const session = this.sessions.get(currentId);
        if (
          !session ||
          session.revoked ||
          session.refreshExpiresAt * 1000 <= input.nowMs
        ) {
          return { status: 'invalid' as const };
        }
        this.refreshIndex.delete(session.refreshTokenHash);
        if (session.previousRefreshTokenHash) {
          this.previousRefreshIndex.delete(session.previousRefreshTokenHash);
        }
        session.previousRefreshTokenHash = session.refreshTokenHash;
        session.refreshTokenHash = input.nextRefreshTokenHash;
        session.rotatedAtMs = input.nowMs;
        session.issuedAt = input.issuedAt;
        session.expiresAt = input.expiresAt;
        session.lastSeen = input.issuedAt;
        this.sessions.delete(session.tokenId);
        session.tokenId = input.nextTokenId;
        this.sessions.set(session.tokenId, session);
        this.refreshIndex.set(session.refreshTokenHash, session.tokenId);
        this.previousRefreshIndex.set(session.previousRefreshTokenHash, session.tokenId);
        return { status: 'rotated' as const, session: toRecord(session) };
      }

      const previousId = this.previousRefreshIndex.get(input.refreshTokenHash);
      if (!previousId) return { status: 'invalid' as const };
      const session = this.sessions.get(previousId);
      if (!session) return { status: 'invalid' as const };
      if (
        session.rotatedAtMs !== undefined &&
        input.nowMs - session.rotatedAtMs <= REFRESH_RACE_GRACE_MS
      ) {
        return { status: 'raced' as const };
      }
      this.revokeFamilyLocked(session.familyId);
      return { status: 'reused' as const, familyId: session.familyId };
    });
  }

  prune(nowMs: number, limit: number): Promise<number> {
    return this.mutex.run(() => {
      let removed = 0;
      for (const [id, entry] of this.nonces) {
        if (removed >= limit) break;
        if (entry.expiresAtMs <= nowMs) {
          this.nonces.delete(id);
          removed += 1;
        }
      }
      for (const [tokenId, session] of this.sessions) {
        if (removed >= limit) break;
        if (session.refreshExpiresAt * 1000 <= nowMs) {
          this.sessions.delete(tokenId);
          this.refreshIndex.delete(session.refreshTokenHash);
          if (session.previousRefreshTokenHash) {
            this.previousRefreshIndex.delete(session.previousRefreshTokenHash);
          }
          removed += 1;
        }
      }
      return removed;
    });
  }

  private dropExpiredNonces(nowMs: number): void {
    for (const [id, entry] of this.nonces) {
      if (entry.expiresAtMs <= nowMs) this.nonces.delete(id);
    }
  }

  private revokeFamilyLocked(familyId: string): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.familyId === familyId && !session.revoked) {
        session.revoked = true;
        count += 1;
      }
    }
    return count;
  }
}

const SESSION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS seller_auth_nonces (
  nonce_id TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE IF NOT EXISTS seller_sessions (
  token_id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  account VARCHAR(56) NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen TIMESTAMPTZ NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  previous_refresh_token_hash TEXT UNIQUE,
  refresh_expires_at TIMESTAMPTZ NOT NULL,
  rotated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_seller_sessions_account ON seller_sessions(account);
CREATE INDEX IF NOT EXISTS idx_seller_sessions_family ON seller_sessions(family_id);
CREATE INDEX IF NOT EXISTS idx_seller_auth_nonces_expires ON seller_auth_nonces(expires_at);
`;

function fromRow(row: any): SessionRecord {
  return {
    tokenId: row.token_id,
    familyId: row.family_id,
    account: row.account,
    issuedAt: Math.floor(new Date(row.issued_at).getTime() / 1000),
    expiresAt: Math.floor(new Date(row.expires_at).getTime() / 1000),
    refreshExpiresAt: Math.floor(new Date(row.refresh_expires_at).getTime() / 1000),
    lastSeen: Math.floor(new Date(row.last_seen).getTime() / 1000),
    revoked: Boolean(row.revoked),
  };
}

function toTimestamp(unixSeconds: number): Date {
  return new Date(unixSeconds * 1000);
}

export class PostgresSessionStore implements SessionStore {
  private schemaReady: Promise<void> | null = null;

  constructor(private readonly maxNonces = MAX_NONCE_ENTRIES) {}

  private ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = pool.query(SESSION_SCHEMA_SQL).then(() => undefined);
    }
    return this.schemaReady;
  }

  async rememberNonce(nonceId: string, expiresAtMs: number): Promise<boolean> {
    await this.ensureSchema();
    await pool.query('DELETE FROM seller_auth_nonces WHERE expires_at <= NOW()');
    const count = await pool.query('SELECT COUNT(*)::int AS count FROM seller_auth_nonces');
    if ((count.rows[0]?.count ?? 0) >= this.maxNonces) return false;
    await pool.query(
      `INSERT INTO seller_auth_nonces (nonce_id, expires_at, consumed)
       VALUES ($1, $2, FALSE)
       ON CONFLICT (nonce_id) DO NOTHING`,
      [nonceId, new Date(expiresAtMs)],
    );
    return true;
  }

  async consumeNonce(nonceId: string, nowMs: number): Promise<ConsumeNonceResult> {
    await this.ensureSchema();
    const updated = await pool.query(
      `UPDATE seller_auth_nonces
       SET consumed = TRUE
       WHERE nonce_id = $1 AND consumed = FALSE AND expires_at > $2
       RETURNING nonce_id`,
      [nonceId, new Date(nowMs)],
    );
    if (updated.rowCount === 1) return 'ok';
    const existing = await pool.query(
      'SELECT consumed, expires_at FROM seller_auth_nonces WHERE nonce_id = $1',
      [nonceId],
    );
    const row = existing.rows[0];
    if (row?.consumed && new Date(row.expires_at).getTime() > nowMs) return 'replayed';
    return 'unknown';
  }

  async createSession(session: NewSession): Promise<SessionRecord> {
    await this.ensureSchema();
    const result = await pool.query(
      `INSERT INTO seller_sessions (
         token_id, family_id, account, issued_at, expires_at, last_seen, revoked,
         refresh_token_hash, refresh_expires_at
       ) VALUES ($1, $2, $3, $4, $5, $4, FALSE, $6, $7)
       RETURNING *`,
      [
        session.tokenId,
        session.familyId,
        session.account,
        toTimestamp(session.issuedAt),
        toTimestamp(session.expiresAt),
        session.refreshTokenHash,
        toTimestamp(session.refreshExpiresAt),
      ],
    );
    return fromRow(result.rows[0]);
  }

  async getSession(tokenId: string): Promise<SessionRecord | undefined> {
    await this.ensureSchema();
    const result = await pool.query('SELECT * FROM seller_sessions WHERE token_id = $1', [tokenId]);
    return result.rows[0] ? fromRow(result.rows[0]) : undefined;
  }

  async touchSession(tokenId: string, lastSeen: number): Promise<boolean> {
    await this.ensureSchema();
    const result = await pool.query(
      `UPDATE seller_sessions
       SET last_seen = $2
       WHERE token_id = $1 AND revoked = FALSE
       RETURNING token_id`,
      [tokenId, toTimestamp(lastSeen)],
    );
    return result.rowCount === 1;
  }

  async revokeSession(tokenId: string): Promise<boolean> {
    await this.ensureSchema();
    const result = await pool.query(
      `UPDATE seller_sessions SET revoked = TRUE WHERE token_id = $1 AND revoked = FALSE`,
      [tokenId],
    );
    return result.rowCount === 1;
  }

  async revokeAccount(account: string): Promise<number> {
    await this.ensureSchema();
    const result = await pool.query(
      `UPDATE seller_sessions SET revoked = TRUE WHERE account = $1 AND revoked = FALSE`,
      [account],
    );
    return result.rowCount ?? 0;
  }

  async revokeFamily(familyId: string): Promise<number> {
    await this.ensureSchema();
    const result = await pool.query(
      `UPDATE seller_sessions SET revoked = TRUE WHERE family_id = $1 AND revoked = FALSE`,
      [familyId],
    );
    return result.rowCount ?? 0;
  }

  async listActiveSessions(account: string, now: number): Promise<SessionRecord[]> {
    await this.ensureSchema();
    const result = await pool.query(
      `SELECT * FROM seller_sessions
       WHERE account = $1 AND revoked = FALSE AND refresh_expires_at > $2
       ORDER BY issued_at DESC`,
      [account, toTimestamp(now)],
    );
    return result.rows.map(fromRow);
  }

  async rotateRefresh(input: {
    refreshTokenHash: string;
    nextRefreshTokenHash: string;
    nextTokenId: string;
    issuedAt: number;
    expiresAt: number;
    nowMs: number;
  }): Promise<RotateRefreshResult> {
    await this.ensureSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        `SELECT * FROM seller_sessions WHERE refresh_token_hash = $1 FOR UPDATE`,
        [input.refreshTokenHash],
      );
      const row = current.rows[0];
      if (row) {
        if (row.revoked || new Date(row.refresh_expires_at).getTime() <= input.nowMs) {
          await client.query('COMMIT');
          return { status: 'invalid' };
        }
        const updated = await client.query(
          `UPDATE seller_sessions
           SET token_id = $2,
               previous_refresh_token_hash = refresh_token_hash,
               refresh_token_hash = $3,
               issued_at = $4,
               expires_at = $5,
               last_seen = $4,
               rotated_at = $6
           WHERE token_id = $1
           RETURNING *`,
          [
            row.token_id,
            input.nextTokenId,
            input.nextRefreshTokenHash,
            toTimestamp(input.issuedAt),
            toTimestamp(input.expiresAt),
            new Date(input.nowMs),
          ],
        );
        await client.query('COMMIT');
        return { status: 'rotated', session: fromRow(updated.rows[0]) };
      }

      const previous = await client.query(
        `SELECT * FROM seller_sessions WHERE previous_refresh_token_hash = $1 FOR UPDATE`,
        [input.refreshTokenHash],
      );
      const reused = previous.rows[0];
      if (!reused) {
        await client.query('COMMIT');
        return { status: 'invalid' };
      }
      const rotatedAt = reused.rotated_at ? new Date(reused.rotated_at).getTime() : 0;
      if (rotatedAt && input.nowMs - rotatedAt <= REFRESH_RACE_GRACE_MS) {
        await client.query('COMMIT');
        return { status: 'raced' };
      }
      await client.query(
        `UPDATE seller_sessions SET revoked = TRUE WHERE family_id = $1 AND revoked = FALSE`,
        [reused.family_id],
      );
      await client.query('COMMIT');
      return { status: 'reused', familyId: reused.family_id };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async prune(nowMs: number, limit: number): Promise<number> {
    await this.ensureSchema();
    const nonces = await pool.query(
      `DELETE FROM seller_auth_nonces
       WHERE nonce_id IN (
         SELECT nonce_id FROM seller_auth_nonces WHERE expires_at <= $1 LIMIT $2
       )`,
      [new Date(nowMs), limit],
    );
    const remaining = Math.max(0, limit - (nonces.rowCount ?? 0));
    const sessions = remaining
      ? await pool.query(
          `DELETE FROM seller_sessions
           WHERE token_id IN (
             SELECT token_id FROM seller_sessions WHERE refresh_expires_at <= $1 LIMIT $2
           )`,
          [new Date(nowMs), remaining],
        )
      : { rowCount: 0 };
    return (nonces.rowCount ?? 0) + (sessions.rowCount ?? 0);
  }
}

let storeInstance: SessionStore | null = null;

/**
 * Select memory or Postgres session storage using the same DATABASE_URL rule
 * as invoice storage. A configured database that cannot be reached fails hard.
 */
export async function getSessionStore(): Promise<SessionStore> {
  if (storeInstance) return storeInstance;

  if (process.env.DATABASE_URL) {
    try {
      await pool.query('SELECT 1');
      storeInstance = new PostgresSessionStore();
      return storeInstance;
    } catch (error: any) {
      throw new Error(`DATABASE_URL is set but database connection failed: ${error.message}`);
    }
  }

  storeInstance = new MemorySessionStore();
  return storeInstance;
}

/** Replace the process store (for tests). */
export function setSessionStore(store: SessionStore | null): void {
  storeInstance = store;
}

export function resetSessionStore(): void {
  storeInstance = null;
}

/**
 * Starts the bounded expiry sweep. The timer is unref'd and the caller skips
 * this under NODE_ENV=test.
 */
export function startSessionSweep(
  store: SessionStore,
  intervalMs: number = SESSION_SWEEP_INTERVAL_MS,
): () => void {
  const timer = setInterval(() => {
    void store.prune(Date.now(), SESSION_SWEEP_BATCH).catch((error) => {
      console.error('Session sweep failed:', error);
    });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
