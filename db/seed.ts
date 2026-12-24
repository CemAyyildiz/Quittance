/**
 * Loads db/seed.sql into the configured Postgres database.
 * Usage (from backend/): npm run db:seed
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { databaseSslOptions, getConfig } from '../backend/src/config/env';

async function main(): Promise<void> {
  const config = getConfig();
  if (!config.databaseUrl) {
    throw new Error('DATABASE_URL is required to seed the database');
  }
  const pool = new Pool({
    connectionString: config.databaseUrl,
    ssl: databaseSslOptions(config),
  });
  try {
    const sql = readFileSync(join(__dirname, 'seed.sql'), 'utf8');
    await pool.query(sql);
    console.log('Seed data loaded.');
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('Seed error:', error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
