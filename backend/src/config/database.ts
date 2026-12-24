/**
 * Database pool (Postgres).
 *
 * This pool is reserved for the post-MVP Postgres integration and is NOT used
 * by the current in-memory MVP server. The MVP runs entirely in memory, so this
 * module has no runtime effect until Postgres is wired in.
 */
import { Pool } from 'pg';
import { databaseSslOptions, getConfig } from './env';
import logger from '../utils/log';
import { requestShutdown } from '../lifecycle/runtime';

const config = getConfig();

export const pool = new Pool({
  connectionString: config.databaseUrl,
  // Production verifies the server certificate; supply DATABASE_SSL_CA when
  // the database uses a private CA.
  ssl: databaseSslOptions(config),
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

// An error on an idle pooled client used to `process.exit(-1)` on the spot,
// dropping in-flight requests. Now it is logged and turned into an orderly
// shutdown (drain, stop jobs, exit 1) so the supervisor restarts us cleanly.
// When no server was started (imported in tests/scripts) we only log.
pool.on('error', (err) => {
  logger.error('Unexpected database pool error', { err });
  requestShutdown('database pool error', 1);
});

export const query = async (text: string, params?: any[]) => {
  const start = Date.now();
  const res = await pool.query(text, params);
  const duration = Date.now() - start;
  // debug: query text only (never parameters), off at the default level.
  logger.debug('Executed query', { text, durationMs: duration, rows: res.rowCount });
  return res;
};

export default pool;

