/**
 * Storage health check used by readiness and /api/health/detail (#1279).
 * Separate from ./runtime so config/database.ts can import runtime without a
 * cycle.
 */
import { pool } from '../config/database';

export interface StorageCheck {
  mode: 'memory' | 'postgres';
  reachable: boolean;
  migrated: boolean;
  latencyMs: number;
  error?: string;
}

/**
 * Storage reachability + "migrated" check.
 *
 * Memory mode is trivially reachable. With DATABASE_URL one round trip proves
 * both that Postgres answers and that the invoices table exists (i.e. the
 * migrations ran). Importing the pool module only constructs the Pool; no
 * connection is opened in memory mode.
 */
export async function checkStorage(timeoutMs = 2_000): Promise<StorageCheck> {
  const started = Date.now();
  if (!process.env.DATABASE_URL) {
    return { mode: 'memory', reachable: true, migrated: true, latencyMs: Date.now() - started };
  }
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const res = await Promise.race([
      pool.query<{ migrated: boolean }>(
        "SELECT to_regclass('public.invoices') IS NOT NULL AS migrated",
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Storage check timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    return {
      mode: 'postgres',
      reachable: true,
      migrated: res.rows[0]?.migrated === true,
      latencyMs: Date.now() - started,
    };
  } catch (error) {
    return {
      mode: 'postgres',
      reachable: false,
      migrated: false,
      latencyMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

