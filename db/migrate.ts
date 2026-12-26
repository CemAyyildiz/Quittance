/**
 * Versioned, checksummed SQL migration runner.
 *
 *   npm run db:migrate                 # apply pending migrations
 *   npm run db:migrate -- --status     # show applied / pending migrations
 *   npm run db:migrate -- --dry-run    # list what would be applied
 *
 * Files in db/migrations/ run in name order, each inside one transaction, and
 * are recorded in schema_migrations with their SHA-256 checksum. A session
 * advisory lock serialises concurrent runners. A changed checksum for an
 * already-applied file aborts without changing anything.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Client, Pool } from 'pg';
import { databaseSslOptions, getConfig } from '../backend/src/config/env';

// db/migrate.ts runs from db/ with tsx, so bare imports resolve from db/
// first. Resolve pg from backend/, where the dependency is installed.
const backendRequire = createRequire(join(__dirname, '../backend/package.json'));
const { Pool: PgPool } = backendRequire('pg') as typeof import('pg');

export const SCHEMA_MIGRATIONS_TABLE = 'schema_migrations';
export const MIGRATION_LOCK_KEY = 774422001;

export interface MigrationFile {
  version: string;
  filename: string;
  sql: string;
  checksum: string;
}

export interface AppliedMigration {
  version: string;
  checksum: string;
  applied_at: Date;
}

export type Queryable = Pick<Client, 'query'>;

export interface RunMigrationsOptions {
  dryRun?: boolean;
  migrationsDir?: string;
  log?: (message: string) => void;
}

export interface MigrationStatusRow {
  version: string;
  checksum: string;
  state: 'applied' | 'pending' | 'drift';
}

export function checksumSql(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

export function loadMigrationFiles(migrationsDir = join(__dirname, 'migrations')): MigrationFile[] {
  return readdirSync(migrationsDir)
    .filter((filename) => filename.endsWith('.sql'))
    .sort()
    .map((filename) => {
      const sql = readFileSync(join(migrationsDir, filename), 'utf8');
      return {
        version: filename.replace(/\.sql$/, ''),
        filename,
        sql,
        checksum: checksumSql(sql),
      };
    });
}

async function ensureMigrationsTable(client: Queryable): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${SCHEMA_MIGRATIONS_TABLE} (
      version TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function getAppliedMigrations(client: Queryable): Promise<AppliedMigration[]> {
  const exists = await client.query(
    'SELECT TO_REGCLASS($1) AS table_name',
    [SCHEMA_MIGRATIONS_TABLE],
  );
  if (!exists.rows[0]?.table_name) return [];
  const result = await client.query(
    `SELECT version, checksum, applied_at FROM ${SCHEMA_MIGRATIONS_TABLE} ORDER BY version`,
  );
  return result.rows as AppliedMigration[];
}

/** Check every applied migration's checksum against the file on disk. */
export function findChecksumDrift(
  files: MigrationFile[],
  applied: AppliedMigration[],
): Array<{ file: MigrationFile; appliedChecksum: string }> {
  const byVersion = new Map(applied.map((row) => [row.version, row.checksum]));
  const drift: Array<{ file: MigrationFile; appliedChecksum: string }> = [];
  for (const file of files) {
    const appliedChecksum = byVersion.get(file.version);
    if (appliedChecksum !== undefined && appliedChecksum !== file.checksum) {
      drift.push({ file, appliedChecksum });
    }
  }
  return drift;
}

export function assertNoChecksumDrift(
  files: MigrationFile[],
  applied: AppliedMigration[],
): void {
  const drift = findChecksumDrift(files, applied);
  if (drift.length === 0) return;
  const details = drift
    .map(({ file, appliedChecksum }) =>
      `  ${file.filename}: applied checksum ${appliedChecksum}, current checksum ${file.checksum}`,
    )
    .join('\n');
  throw new Error(
    `Migration checksum drift detected. An already-applied migration file changed:\n${details}\n` +
    'Restore the original file and add a new migration instead.',
  );
}

export function buildMigrationStatus(
  files: MigrationFile[],
  applied: AppliedMigration[],
): MigrationStatusRow[] {
  const byVersion = new Map(applied.map((row) => [row.version, row.checksum]));
  return files.map((file) => {
    const appliedChecksum = byVersion.get(file.version);
    return {
      version: file.version,
      checksum: file.checksum,
      state:
        appliedChecksum === undefined
          ? 'pending'
          : appliedChecksum === file.checksum
            ? 'applied'
            : 'drift',
    };
  });
}

/**
 * Apply pending migrations on one database connection. The connection must be
 * dedicated so the advisory lock, transaction and unlock all use the same
 * session.
 */
export async function runMigrations(
  client: Queryable,
  options: RunMigrationsOptions = {},
): Promise<{ applied: string[]; skipped: string[]; pending: string[] }> {
  const log = options.log ?? ((message: string) => console.log(message));
  const files = loadMigrationFiles(options.migrationsDir);

  await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
  try {
    const appliedRows = await getAppliedMigrations(client);
    assertNoChecksumDrift(files, appliedRows);
    const appliedVersions = new Set(appliedRows.map((row) => row.version));

    const pending = files.filter((file) => !appliedVersions.has(file.version));
    const skipped = files
      .filter((file) => appliedVersions.has(file.version))
      .map((file) => file.version);

    if (options.dryRun) {
      for (const file of pending) {
        log(`[dry-run] would apply ${file.filename}`);
      }
      if (pending.length === 0) log('No pending migrations.');
      return { applied: [], skipped, pending: pending.map((file) => file.version) };
    }

    const applied: string[] = [];
    for (const file of pending) {
      log(`Applying ${file.filename} ...`);
      try {
        await client.query('BEGIN');
        // Created inside the first migration's transaction so a failed first
        // migration leaves no partial schema behind.
        await ensureMigrationsTable(client);
        await client.query(file.sql);
        await client.query(
          `INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (version, checksum) VALUES ($1, $2)`,
          [file.version, file.checksum],
        );
        await client.query('COMMIT');
        applied.push(file.version);
        log(`Applied ${file.filename}`);
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // The connection may already be unusable; the original error matters.
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Migration ${file.filename} failed: ${message}`);
      }
    }
    if (applied.length === 0) log('Database schema is up to date.');
    return { applied, skipped, pending: [] };
    // Read schema file
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf-8');

    // Execute schema
    await pool.query(schema);

    // Apply incremental migrations in filename order (idempotent SQL).
    const migrationsDir = path.join(__dirname, 'migrations');
    if (fs.existsSync(migrationsDir)) {
      const files = fs.readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort();
      for (const file of files) {
        await pool.query(fs.readFileSync(path.join(migrationsDir, file), 'utf-8'));
        console.log(`  - migration ${file}`);
      }
    }

    console.log('✅ Database migration completed successfully!\n');
    console.log('📋 Created tables:');
    console.log('  - users');
    console.log('  - invoices');
    console.log('  - transactions');
    console.log('  - payment_events');
    console.log('  - webhook_outbox');
    console.log('  - webhook_attempts');
    console.log('  - webhook_destinations');
    console.log('\n📊 Created views:');
    console.log('  - invoice_stats\n');

  } catch (error) {
    console.error('❌ Migration failed:', error);
    throw error;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
  }
}

export async function migrationStatus(
  client: Queryable,
  migrationsDir?: string,
): Promise<MigrationStatusRow[]> {
  const files = loadMigrationFiles(migrationsDir);
  const applied = await getAppliedMigrations(client);
  // Status reports drift instead of aborting so an operator can inspect it.
  return buildMigrationStatus(files, applied);
}

async function withDedicatedClient<T>(
  pool: Pool,
  fn: (client: Queryable) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  const status = args.includes('--status');
  const dryRun = args.includes('--dry-run');

  const config = getConfig();
  if (!config.databaseUrl) {
    throw new Error('DATABASE_URL is required to run migrations');
  }

  const pool = new PgPool({
    connectionString: config.databaseUrl,
    ssl: databaseSslOptions(config),
  });

  try {
    await withDedicatedClient(pool, async (client) => {
      if (status) {
        const rows = await migrationStatus(client);
        for (const row of rows) {
          console.log(`${row.state.padEnd(7)} ${row.version}  ${row.checksum}`);
        }
        return;
      }
      const result = await runMigrations(client, { dryRun });
      if (!dryRun) {
        console.log(
          `Migrations complete: ${result.applied.length} applied, ${result.skipped.length} already applied.`,
        );
      }
    });
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('Migration error:', error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
