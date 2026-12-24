/**
 * Session and challenge-nonce storage for seller authentication.
 *
 * Memory storage is process-local and disappears on restart. Postgres storage
 * is selected the same way invoice storage is: when DATABASE_URL is set.
 */

import type { Pool } from 'pg';
import { getConfig } from '../config/env';
import logger from '../utils/log';

/** Outstanding challenge nonces across all clients. */
export const MAX_NONCE_ENTRIES = 10_000;
/** Outstanding challenge nonces per client address, so one client cannot fill the store. */
export const MAX_NONCES_PER_CLIENT = 20;
/** Sessions kept by the memory store (Postgres has no cap). */
export const MAX_MEMORY_SESSIONS = 100_000;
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

export type RememberNonceResult = 'ok' | 'client_limit' | 'busy';
export type ConsumeNonceResult = 'ok' | 'replayed' | 'unknown';
export type RotateRefreshResult =
  | { status: 'rotated'; session: SessionRecord }
  | { status: 'raced' }
  | { status: 'reused'; familyId: string }
  | { status: 'invalid' };

export interface RotateRefreshInput {
  refreshTokenHash: string;
  nextRefreshTokenHash: string;
  nextTokenId: string;
  issuedAt: number;
  expiresAt: number;
  nowMs: number;
}

/** Thrown when the memory store holds MAX_MEMORY_SESSIONS live sessions. */
export class SessionStoreFullError extends Error {
  constructor() {
    super('Session store is full');
  }
}

export interface SessionStore {
  rememberNonce(nonceId: string, expiresAtMs: number, clientKey: string): Promise<RememberNonceResult>;
  consumeNonce(nonceId: string, nowMs: number): Promise<ConsumeNonceResult>;
  createSession(session: NewSession): Promise<SessionRecord>;
  getSession(tokenId: string): Promise<SessionRecord | undefined>;
  touchSession(tokenId: string, lastSeen: number): Promise<boolean>;
  revokeSession(tokenId: string): Promise<boolean>;
  revokeAccount(account: string): Promise<number>;
  revokeFamily(familyId: string): Promise<number>;
  listActiveSessions(account: string, now: number): Promise<SessionRecord[]>;
  rotateRefresh(input: RotateRefreshInput): Promise<RotateRefreshResult>;
  prune(nowMs: number, limit: number): Promise<number>;
}

interface NonceEntry {
  expiresAtMs: number;
  consumed: boolean;
  clientKey: string;
}

interface MemorySession extends SessionRecord {
  refreshTokenHash: string;
  previousRefreshTokenHash?: string;
  rotatedAtMs?: number;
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

/**
 * Every operation runs synchronously inside one call, so no request can see
 * another one half done.
 */
export class MemorySessionStore implements SessionStore {
  private readonly nonces = new Map<string, NonceEntry>();
  private readonly noncesPerClient = new Map<string, number>();
  private readonly sessions = new Map<string, MemorySession>();
  private readonly refreshIndex = new Map<string, string>();
  private readonly previousRefreshIndex = new Map<string, string>();

  constructor(
    private readonly maxNonces = MAX_NONCE_ENTRIES,
    private readonly maxNoncesPerClient = MAX_NONCES_PER_CLIENT,
    private readonly maxSessions = MAX_MEMORY_SESSIONS,
  ) {}

  rememberNonce(nonceId: string, expiresAtMs: number, clientKey: string): Promise<RememberNonceResult> {
    this.dropExpiredNonces(Date.now());
    if (this.nonces.has(nonceId)) return Promise.resolve('ok');
    if ((this.noncesPerClient.get(clientKey) ?? 0) >= this.maxNoncesPerClient) {
      return Promise.resolve('client_limit');
    }
    if (this.nonces.size >= this.maxNonces) return Promise.resolve('busy');
    this.nonces.set(nonceId, { expiresAtMs, consumed: false, clientKey });
    this.noncesPerClient.set(clientKey, (this.noncesPerClient.get(clientKey) ?? 0) + 1);
    return Promise.resolve('ok');
  }

  consumeNonce(nonceId: string, nowMs: number): Promise<ConsumeNonceResult> {
    const entry = this.nonces.get(nonceId);
    if (!entry || entry.expiresAtMs <= nowMs) return Promise.resolve('unknown');
    if (entry.consumed) return Promise.resolve('replayed');
    entry.consumed = true;
    return Promise.resolve('ok');
  }

  createSession(session: NewSession): Promise<SessionRecord> {
    try {
      return Promise.resolve(this.insertSession(session));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /** Synchronous insert; also used by the test session fixture. */
  insertSession(session: NewSession): SessionRecord {
    if (this.sessions.size >= this.maxSessions) {
      this.pruneSync(Date.now(), Number.POSITIVE_INFINITY);
      if (this.sessions.size >= this.maxSessions) throw new SessionStoreFullError();
    }
    const record: MemorySession = {
      ...session,
      lastSeen: session.issuedAt,
      revoked: false,
    };
    this.sessions.set(record.tokenId, record);
    this.refreshIndex.set(record.refreshTokenHash, record.tokenId);
    return toRecord(record);
  }

  getSession(tokenId: string): Promise<SessionRecord | undefined> {
    const session = this.sessions.get(tokenId);
    return Promise.resolve(session ? toRecord(session) : undefined);
  }

  touchSession(tokenId: string, lastSeen: number): Promise<boolean> {
    const session = this.sessions.get(tokenId);
    if (!session || session.revoked) return Promise.resolve(false);
    session.lastSeen = lastSeen;
    return Promise.resolve(true);
  }

  revokeSession(tokenId: string): Promise<boolean> {
    const session = this.sessions.get(tokenId);
    if (!session || session.revoked) return Promise.resolve(false);
    session.revoked = true;
    return Promise.resolve(true);
  }

  revokeAccount(account: string): Promise<number> {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.account === account && !session.revoked) {
        session.revoked = true;
        count += 1;
      }
    }
    return Promise.resolve(count);
  }

  revokeFamily(familyId: string): Promise<number> {
    return Promise.resolve(this.revokeFamilySync(familyId));
  }

  listActiveSessions(account: string, now: number): Promise<SessionRecord[]> {
    const active: SessionRecord[] = [];
    for (const session of this.sessions.values()) {
      if (session.account === account && !session.revoked && session.refreshExpiresAt > now) {
        active.push(toRecord(session));
      }
    }
    return Promise.resolve(active.sort((a, b) => b.issuedAt - a.issuedAt));
  }

  rotateRefresh(input: RotateRefreshInput): Promise<RotateRefreshResult> {
    const currentId = this.refreshIndex.get(input.refreshTokenHash);
    if (currentId) {
      const session = this.sessions.get(currentId);
      if (!session || session.revoked || session.refreshExpiresAt * 1000 <= input.nowMs) {
        return Promise.resolve({ status: 'invalid' });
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
      // The previous access token names the old id, so it stops working here.
      this.sessions.delete(session.tokenId);
      session.tokenId = input.nextTokenId;
      this.sessions.set(session.tokenId, session);
      this.refreshIndex.set(session.refreshTokenHash, session.tokenId);
      this.previousRefreshIndex.set(session.previousRefreshTokenHash, session.tokenId);
      return Promise.resolve({ status: 'rotated', session: toRecord(session) });
    }

    const previousId = this.previousRefreshIndex.get(input.refreshTokenHash);
    const session = previousId ? this.sessions.get(previousId) : undefined;
    if (!session) return Promise.resolve({ status: 'invalid' });
    if (session.rotatedAtMs !== undefined && input.nowMs - session.rotatedAtMs <= REFRESH_RACE_GRACE_MS) {
      return Promise.resolve({ status: 'raced' });
    }
    this.revokeFamilySync(session.familyId);
    return Promise.resolve({ status: 'reused', familyId: session.familyId });
  }

  prune(nowMs: number, limit: number): Promise<number> {
    return Promise.resolve(this.pruneSync(nowMs, limit));
  }

  private pruneSync(nowMs: number, limit: number): number {
    let removed = 0;
    for (const [id, entry] of this.nonces) {
      if (removed >= limit) break;
      if (entry.expiresAtMs <= nowMs) {
        this.deleteNonce(id, entry);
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
  }

  private deleteNonce(id: string, entry: NonceEntry): void {
    this.nonces.delete(id);
    const left = (this.noncesPerClient.get(entry.clientKey) ?? 1) - 1;
    if (left > 0) this.noncesPerClient.set(entry.clientKey, left);
    else this.noncesPerClient.delete(entry.clientKey);
  }

  private dropExpiredNonces(nowMs: number): void {
    for (const [id, entry] of this.nonces) {
      if (entry.expiresAtMs <= nowMs) this.deleteNonce(id, entry);
    }
  }

  private revokeFamilySync(familyId: string): number {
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

// Kept in step with the seller session tables in db/schema.sql.
const SESSION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS seller_auth_nonces (
  nonce_id TEXT PRIMARY KEY,
  client_key TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_seller_auth_nonces_client ON seller_auth_nonces(client_key);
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

  constructor(
    private readonly db: Pick<Pool, 'query' | 'connect'>,
    private readonly maxNonces = MAX_NONCE_ENTRIES,
    private readonly maxNoncesPerClient = MAX_NONCES_PER_CLIENT,
  ) {}

  private ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.db.query(SESSION_SCHEMA_SQL).then(
        () => undefined,
        (error) => {
          this.schemaReady = null;
          throw error;
        },
      );
    }
    return this.schemaReady;
  }

  async rememberNonce(nonceId: string, expiresAtMs: number, clientKey: string): Promise<RememberNonceResult> {
    await this.ensureSchema();
    await this.db.query('DELETE FROM seller_auth_nonces WHERE expires_at <= NOW()');
    const inserted = await this.db.query(
      `INSERT INTO seller_auth_nonces (nonce_id, client_key, expires_at, consumed)
       SELECT $1::text, $2::text, $3::timestamptz, FALSE
       WHERE (SELECT COUNT(*) FROM seller_auth_nonces WHERE client_key = $2::text) < $4::int
         AND (SELECT COUNT(*) FROM seller_auth_nonces) < $5::int
       ON CONFLICT (nonce_id) DO NOTHING`,
      [nonceId, clientKey, new Date(expiresAtMs), this.maxNoncesPerClient, this.maxNonces],
    );
    if (inserted.rowCount === 1) return 'ok';
    const perClient = await this.db.query(
      'SELECT COUNT(*)::int AS count FROM seller_auth_nonces WHERE client_key = $1',
      [clientKey],
    );
    return (perClient.rows[0]?.count ?? 0) >= this.maxNoncesPerClient ? 'client_limit' : 'busy';
  }

  async consumeNonce(nonceId: string, nowMs: number): Promise<ConsumeNonceResult> {
    await this.ensureSchema();
    const updated = await this.db.query(
      `UPDATE seller_auth_nonces
       SET consumed = TRUE
       WHERE nonce_id = $1 AND consumed = FALSE AND expires_at > $2
       RETURNING nonce_id`,
      [nonceId, new Date(nowMs)],
    );
    if (updated.rowCount === 1) return 'ok';
    const existing = await this.db.query(
      'SELECT consumed, expires_at FROM seller_auth_nonces WHERE nonce_id = $1',
      [nonceId],
    );
    const row = existing.rows[0];
    if (row?.consumed && new Date(row.expires_at).getTime() > nowMs) return 'replayed';
    return 'unknown';
  }

  async createSession(session: NewSession): Promise<SessionRecord> {
    await this.ensureSchema();
    const result = await this.db.query(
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
    const result = await this.db.query('SELECT * FROM seller_sessions WHERE token_id = $1', [tokenId]);
    return result.rows[0] ? fromRow(result.rows[0]) : undefined;
  }

  async touchSession(tokenId: string, lastSeen: number): Promise<boolean> {
    await this.ensureSchema();
    const result = await this.db.query(
      `UPDATE seller_sessions SET last_seen = $2 WHERE token_id = $1 AND revoked = FALSE`,
      [tokenId, toTimestamp(lastSeen)],
    );
    return result.rowCount === 1;
  }

  async revokeSession(tokenId: string): Promise<boolean> {
    await this.ensureSchema();
    const result = await this.db.query(
      `UPDATE seller_sessions SET revoked = TRUE WHERE token_id = $1 AND revoked = FALSE`,
      [tokenId],
    );
    return result.rowCount === 1;
  }

  async revokeAccount(account: string): Promise<number> {
    await this.ensureSchema();
    const result = await this.db.query(
      `UPDATE seller_sessions SET revoked = TRUE WHERE account = $1 AND revoked = FALSE`,
      [account],
    );
    return result.rowCount ?? 0;
  }

  async revokeFamily(familyId: string): Promise<number> {
    await this.ensureSchema();
    const result = await this.db.query(
      `UPDATE seller_sessions SET revoked = TRUE WHERE family_id = $1 AND revoked = FALSE`,
      [familyId],
    );
    return result.rowCount ?? 0;
  }

  async listActiveSessions(account: string, now: number): Promise<SessionRecord[]> {
    await this.ensureSchema();
    const result = await this.db.query(
      `SELECT * FROM seller_sessions
       WHERE account = $1 AND revoked = FALSE AND refresh_expires_at > $2
       ORDER BY issued_at DESC`,
      [account, toTimestamp(now)],
    );
    return result.rows.map(fromRow);
  }

  async rotateRefresh(input: RotateRefreshInput): Promise<RotateRefreshResult> {
    await this.ensureSchema();
    const client = await this.db.connect();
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
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async prune(nowMs: number, limit: number): Promise<number> {
    await this.ensureSchema();
    const nonces = await this.db.query(
      `DELETE FROM seller_auth_nonces
       WHERE nonce_id IN (
         SELECT nonce_id FROM seller_auth_nonces WHERE expires_at <= $1 LIMIT $2
       )`,
      [new Date(nowMs), limit],
    );
    const remaining = Math.max(0, limit - (nonces.rowCount ?? 0));
    const sessions = remaining
      ? await this.db.query(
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
let database: Pick<Pool, 'query' | 'connect'> | null = null;

/**
 * The pool Postgres sessions use (server-mvp.ts passes config/database's
 * pool). Taking it as an argument keeps this module from reading the
 * configuration when it is imported.
 */
export function setSessionDatabase(db: Pick<Pool, 'query' | 'connect'>): void {
  database = db;
}

/**
 * Select memory or Postgres session storage using the same DATABASE_URL rule
 * as invoice storage. A configured database that cannot be reached fails hard.
 */
export async function getSessionStore(): Promise<SessionStore> {
  if (storeInstance) return storeInstance;

  if (getConfig().databaseUrl) {
    if (!database) throw new Error('DATABASE_URL is set but no session database pool was provided');
    try {
      await database.query('SELECT 1');
      storeInstance = new PostgresSessionStore(database);
      return storeInstance;
    } catch (error: any) {
      logger.error('DATABASE_URL is set but the session store is unavailable', { err: error });
      throw new Error(`DATABASE_URL is set but database connection failed: ${error.message}`);
    }
  }

  storeInstance = new MemorySessionStore();
  return storeInstance;
}

/**
 * The process memory store, created when none is selected yet. Tests use it
 * to register the sessions of tokens they issue directly.
 */
export function memorySessionStore(): MemorySessionStore {
  storeInstance ??= new MemorySessionStore();
  if (!(storeInstance instanceof MemorySessionStore)) {
    throw new Error('The session store is not the memory store');
  }
  return storeInstance;
}

/** Replace the process store (for tests). */
export function setSessionStore(store: SessionStore | null): void {
  storeInstance = store;
}

export function resetSessionStore(): void {
  storeInstance = null;
}
