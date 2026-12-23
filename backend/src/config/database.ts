/**
 * Database pool (Postgres).
 *
 * This pool is reserved for the post-MVP Postgres integration and is NOT used
 * by the current in-memory MVP server. The MVP runs entirely in memory, so this
 * module has no runtime effect until Postgres is wired in.
 */
import { Pool } from 'pg';
import { databaseSslOptions, getConfig } from './env';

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

// An idle-client error must not take the whole process down.
pool.on('error', (err) => {
  console.error('Unexpected database error:', err);
});

export const query = async (text: string, params?: any[]) => {
  const start = Date.now();
  const res = await pool.query(text, params);
  const duration = Date.now() - start;
  console.log('Executed query', { text, duration, rows: res.rowCount });
  return res;
};

export default pool;

