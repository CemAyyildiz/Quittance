/**
 * Leadership: decides whether this process may run a given job right now.
 *
 * Abstracted behind an interface so the runner can be tested with an injected
 * fake and so the in-memory MVP (single process) needs no database.
 */
import { createHash } from 'crypto';
import type { Pool, PoolClient } from 'pg';
import logger, { errorFields } from '../utils/log';

export interface Leadership {
  /**
   * Called before every iteration. Returns true when this instance holds (or
   * just acquired) leadership for `job`. Implementations must verify that the
   * leadership is still real, not merely remembered.
   */
  ensureLeader(job: string): Promise<boolean>;
  /** Gives up leadership for `job` so another instance can take it. */
  release(job: string): Promise<void>;
  /** Releases everything and frees resources. */
  close(): Promise<void>;
}

/** In memory mode there is only one process, so it always leads. */
export class MemoryLeadership implements Leadership {
  async ensureLeader(): Promise<boolean> {
    return true;
  }
  async release(): Promise<void> {}
  async close(): Promise<void> {}
}

/**
 * Stable 64-bit advisory-lock id for a job name.
 *
 * sha256 rather than String#hashCode-style hashing so the id is identical
 * across Node versions/instances and collisions with other names are
 * negligible. Returned as a decimal string because pg cannot bind a BigInt
 * directly; the query casts it with ::bigint.
 */
export function advisoryLockId(job: string): string {
  const digest = createHash('sha256').update(`quittance:job:${job}`).digest();
  return BigInt.asIntN(64, digest.readBigUInt64BE(0)).toString();
}

export interface PostgresLeadershipOptions {
  /** How long the liveness probe on the lock connection may take. */
  probeTimeoutMs?: number;
}

/**
 * Session-level advisory locks (pg_try_advisory_lock) held on ONE dedicated
 * pooled client.
 *
 * Session-level (not transaction-level) because leadership must persist
 * between iterations; one client for all jobs because session locks belong
 * to the connection, and if that connection dies Postgres drops every lock it
 * held, which is exactly the failover we want.
 *
 * A connection can also die silently (NAT timeout, failover) without an
 * 'error' event, in which case we would keep believing we lead while another
 * instance has taken over. So before every run we `SELECT 1` on the lock
 * client; on any failure the client is destroyed and we reconnect and try to
 * re-acquire from scratch.
 */
export class PostgresLeadership implements Leadership {
  private client: PoolClient | null = null;
  private broken = false;
  private readonly held = new Set<string>();
  /** Serialises all use of the single client (connect/probe/lock/unlock). */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly probeTimeoutMs: number;

  constructor(
    private readonly pool: Pool,
    options: PostgresLeadershipOptions = {},
  ) {
    this.probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
  }

  ensureLeader(job: string): Promise<boolean> {
    return this.serialise(async () => {
      const client = await this.liveClient();
      if (this.held.has(job)) return true;
      const res = await this.withTimeout(
        client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS locked', [
          advisoryLockId(job),
        ]),
      );
      const locked = res.rows[0]?.locked === true;
      if (locked) this.held.add(job);
      return locked;
    });
  }

  release(job: string): Promise<void> {
    return this.serialise(async () => {
      if (!this.held.has(job)) return;
      this.held.delete(job);
      if (!this.client || this.broken) return;
      try {
        await this.withTimeout(
          this.client.query('SELECT pg_advisory_unlock($1::bigint)', [advisoryLockId(job)]),
        );
      } catch (error) {
        // Dropping the connection releases the lock anyway.
        logger.warn('Advisory unlock failed', { job, ...errorFields(error) });
        this.discard(error);
      }
    });
  }

  close(): Promise<void> {
    return this.serialise(async () => {
      this.held.clear();
      if (this.client) {
        // Returning the client with an error destroys the connection, which
        // releases any remaining session locks server-side.
        this.client.release(true);
        this.client = null;
      }
    });
  }

  private serialise<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Returns a client proven alive by `SELECT 1`, reconnecting if needed. */
  private async liveClient(): Promise<PoolClient> {
    if (this.client && !this.broken) {
      try {
        await this.withTimeout(this.client.query('SELECT 1'));
        return this.client;
      } catch (error) {
        logger.warn('Leadership connection lost; re-acquiring', errorFields(error));
        this.discard(error);
      }
    } else if (this.client) {
      this.discard();
    }

    const client = await this.pool.connect();
    // Without a listener an idle-connection error would crash the process.
    client.on('error', (error) => {
      logger.warn('Leadership connection error', errorFields(error));
      if (this.client === client) this.broken = true;
    });
    this.client = client;
    this.broken = false;
    return client;
  }

  /** Forget the client and every lock: the server drops them with the session. */
  private discard(error?: unknown): void {
    if (this.client) {
      try {
        this.client.release(error instanceof Error ? error : true);
      } catch {
        // Already released/destroyed.
      }
    }
    this.client = null;
    this.broken = false;
    this.held.clear();
  }

  private withTimeout<T>(p: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Leadership query timed out after ${this.probeTimeoutMs}ms`)),
          this.probeTimeoutMs,
        );
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  }
}
