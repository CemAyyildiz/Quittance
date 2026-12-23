/**
 * Database pool (Postgres).
 *
 * This pool is reserved for the post-MVP Postgres integration and is NOT used
 * by the current in-memory MVP server. The MVP runs entirely in memory, so this
 * module has no runtime effect until Postgres is wired in.
 */
import { Pool } from 'pg';
import dotenv from 'dotenv';
import logger from '../utils/log';

dotenv.config();

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

pool.on('error', (err) => {
  logger.error('Unexpected database error', { err });
  process.exit(-1);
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

