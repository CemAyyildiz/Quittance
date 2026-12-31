import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { PostgresStorage } from '../src/storage/postgres-storage';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertNoChecksumDrift,
  buildMigrationStatus,
  checksumSql,
  findChecksumDrift,
  getAppliedMigrations,
  loadMigrationFiles,
  migrationStatus,
  runMigrations,
  type Queryable,
} from '../../db/migrate';

const committedFiles = () => loadMigrationFiles(resolve(__dirname, '../../db/migrations'));
const DB_URL = process.env.INVOICE_TEST_DATABASE_URL;
const requireDatabase = process.env.REQUIRE_INVOICE_TEST_DATABASE === '1';
if (!DB_URL && requireDatabase) {
  throw new Error('INVOICE_TEST_DATABASE_URL is required for the migration tests.');
}
const describeWithDatabase = DB_URL ? describe : describe.skip;

describe('versioned SQL migrations (issue #1211)', () => {
  it('loads committed migrations in order with stable checksums', () => {
    const files = committedFiles();
    expect(files.map((file) => file.version)).toEqual([
      '0001_baseline',
      '001_webhook_outbox_and_destinations',
      '20261222_seller_profiles',
      '20261231_invoice_store_runtime_schema',
    ]);
    for (const file of files) {
      expect(file.checksum).toBe(checksumSql(readFileSync(join(__dirname, '../../db/migrations', file.filename), 'utf8')));
      expect(file.checksum).toMatch(/^[0-9a-f]{64}$/);
    }
    // The baseline is db/schema.sql as it stood when migrations were introduced.
    const schema = readFileSync(resolve(__dirname, '../../db/schema.sql'), 'utf8');
    expect(files[0].sql.endsWith(schema)).toBe(true);
    // Amounts stay decimal: no migration converts stored units.
    for (const file of files) {
      expect(file.sql).not.toMatch(/10000000|stroop/i);
    }
    for (const file of files) {
      // Each file runs inside the runner's transaction, so it must not commit itself.
      expect(file.sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
    }
  });

  it('detects checksum drift and reports status', () => {
    const files = committedFiles();
    const applied = files.slice(0, 2).map((file) => ({
      version: file.version,
      checksum: file.version === '001_webhook_outbox_and_destinations' ? 'deadbeef' : file.checksum,
      applied_at: new Date(),
    }));
    const drift = findChecksumDrift(files, applied);
    expect(drift).toHaveLength(1);
    expect(drift[0].file.version).toBe('001_webhook_outbox_and_destinations');
    expect(() => assertNoChecksumDrift(files, applied)).toThrow(/drift/i);

    const status = buildMigrationStatus(files, files.slice(0, 2).map((file) => ({
      version: file.version,
      checksum: file.checksum,
      applied_at: new Date(),
    })));
    expect(status.map((row) => row.state)).toEqual([
      'applied', 'applied', 'pending', 'pending',
    ]);
  });

  it('dry-run lists pending migrations without writing anything', async () => {
    const queries: string[] = [];
    const client: Queryable = {
      async query(text: string) {
        queries.push(text);
        if (text.includes('TO_REGCLASS')) return { rows: [{ table_name: null }] } as any;
        return { rows: [] } as any;
      },
    };
    const logs: string[] = [];
    const result = await runMigrations(client, { dryRun: true, log: (line) => logs.push(line) });
    expect(result.applied).toEqual([]);
    expect(result.pending).toContain('0001_baseline');
    expect(result.pending).toContain('20261231_invoice_store_runtime_schema');
    expect(logs.some((line) => line.includes('would apply'))).toBe(true);
    expect(queries.some((q) => /CREATE TABLE/i.test(q))).toBe(false);
    expect(queries.some((q) => /^BEGIN$/i.test(q))).toBe(false);
  });

  it('runs each pending migration in its own transaction and records its checksum', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quittance-migrations-'));
    try {
      writeFileSync(join(dir, '0001_test.sql'), 'CREATE TABLE t1 (id int);');
      const queries: Array<{ text: string; values?: unknown[] }> = [];
      const client: Queryable = {
        async query(text: string, values?: unknown[]) {
          queries.push({ text, values });
          if (text.includes('TO_REGCLASS')) return { rows: [{ table_name: null }] } as any;
          if (text.includes('SELECT version')) return { rows: [] } as any;
          return { rows: [] } as any;
        },
      };
      const result = await runMigrations(client, { migrationsDir: dir, log: () => undefined });
      expect(result.applied).toEqual(['0001_test']);
      expect(queries[0].text).toContain('pg_advisory_lock');
      expect(queries.some((q) => q.text === 'BEGIN')).toBe(true);
      expect(queries.some((q) => q.text.includes('CREATE TABLE t1'))).toBe(true);
      const insert = queries.find((q) => q.text.includes('INSERT INTO schema_migrations'));
      expect(insert?.values?.[0]).toBe('0001_test');
      expect(insert?.values?.[1]).toBe(checksumSql('CREATE TABLE t1 (id int);'));
      expect(queries.some((q) => q.text === 'COMMIT')).toBe(true);
      expect(queries.some((q) => q.text.includes('pg_advisory_unlock'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts a changed already-applied file before starting a transaction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quittance-migrations-'));
    try {
      writeFileSync(join(dir, '0001_test.sql'), 'SELECT 1;');
      const queries: string[] = [];
      const client: Queryable = {
        async query(text: string) {
          queries.push(text);
          if (text.includes('TO_REGCLASS')) return { rows: [{ table_name: 'schema_migrations' }] } as any;
          if (text.includes('SELECT version, checksum')) {
            return { rows: [{ version: '0001_test', checksum: 'changed', applied_at: new Date() }] } as any;
          }
          return { rows: [] } as any;
        },
      };
      await expect(
        runMigrations(client, { migrationsDir: dir, log: () => undefined }),
      ).rejects.toThrow(/drift/i);
      expect(queries.some((q) => q === 'BEGIN')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migration status reports drift instead of throwing', async () => {
    const client: Queryable = {
      async query(text: string) {
        if (text.includes('TO_REGCLASS')) return { rows: [{ table_name: 'schema_migrations' }] } as any;
        if (text.includes('SELECT version, checksum')) {
          return { rows: [{ version: '0001_baseline', checksum: 'changed', applied_at: new Date() }] } as any;
        }
        return { rows: [] } as any;
      },
    };
    const rows = await migrationStatus(client, resolve(__dirname, '../../db/migrations'));
    expect(rows.find((row) => row.version === '0001_baseline')?.state).toBe('drift');
  });
});

describeWithDatabase('versioned SQL migrations against Postgres', () => {
  const cleanups: Array<() => Promise<void>> = [];
  const quiet = { log: () => undefined };
  const schemaSql = readFileSync(resolve(__dirname, '../../db/schema.sql'), 'utf8');
  const legacySql = readFileSync(resolve(__dirname, 'fixtures/legacy-schema.sql'), 'utf8');

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  /** An empty schema of its own, reached through search_path. */
  async function createSchema() {
    const schema = 'migration_test_' + randomUUID().replaceAll('-', '');
    const admin = new Pool({ connectionString: DB_URL, connectionTimeoutMillis: 5_000 });
    const db = new Pool({
      connectionString: DB_URL,
      options: `-c search_path=${schema}`,
      connectionTimeoutMillis: 5_000,
    });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const clients: PoolClient[] = [];
    cleanups.push(async () => {
      for (const client of clients) client.release();
      await db.end();
      try {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await admin.end();
      }
    });
    // The runner needs one session for the lock and the transactions.
    const connect = async () => {
      const client = await db.connect();
      clients.push(client);
      return client;
    };
    return { db, schema, connect };
  }

  /** What a deployment has today: db/schema.sql, then the store's first use. */
  async function createExistingDeployment(before = '') {
    const target = await createSchema();
    if (before) await target.db.query(before);
    await target.db.query(schemaSql);
    await new PostgresStorage(target.db).getAllInvoices();
    return target;
  }

  /** Columns, constraints, indexes, triggers, functions and views of a schema. */
  async function describeSchema(db: Pool, schema: string) {
    const strip = (text: string) => text.replaceAll(`${schema}.`, '').replaceAll(`"${schema}".`, '');
    const columns = await db.query(
      `SELECT table_name, column_name, ordinal_position, data_type, udt_name,
              character_maximum_length, numeric_precision, numeric_scale,
              is_nullable, column_default, is_identity
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name <> 'schema_migrations'
       ORDER BY table_name, column_name`,
      [schema],
    );
    const constraints = await db.query(
      `SELECT rel.relname AS table_name, con.conname, pg_get_constraintdef(con.oid) AS definition
       FROM pg_constraint con
       JOIN pg_class rel ON rel.oid = con.conrelid
       JOIN pg_namespace ns ON ns.oid = rel.relnamespace
       WHERE ns.nspname = $1 AND rel.relname <> 'schema_migrations'
       ORDER BY rel.relname, con.conname`,
      [schema],
    );
    const indexes = await db.query(
      `SELECT tablename, indexname, indexdef FROM pg_indexes
       WHERE schemaname = $1 AND tablename <> 'schema_migrations'
       ORDER BY tablename, indexname`,
      [schema],
    );
    const triggers = await db.query(
      `SELECT rel.relname AS table_name, trg.tgname, pg_get_triggerdef(trg.oid) AS definition
       FROM pg_trigger trg
       JOIN pg_class rel ON rel.oid = trg.tgrelid
       JOIN pg_namespace ns ON ns.oid = rel.relnamespace
       WHERE ns.nspname = $1 AND NOT trg.tgisinternal
       ORDER BY rel.relname, trg.tgname`,
      [schema],
    );
    const functions = await db.query(
      `SELECT pro.proname, pro.prosrc FROM pg_proc pro
       JOIN pg_namespace ns ON ns.oid = pro.pronamespace
       WHERE ns.nspname = $1 ORDER BY pro.proname`,
      [schema],
    );
    const views = await db.query(
      `SELECT viewname, definition FROM pg_views WHERE schemaname = $1 ORDER BY viewname`,
      [schema],
    );
    return JSON.parse(strip(JSON.stringify({
      columns: columns.rows,
      constraints: constraints.rows,
      indexes: indexes.rows,
      triggers: triggers.rows,
      functions: functions.rows,
      views: views.rows,
    })));
  }

  it('applies every file on an empty database, then reruns as a no-op', async () => {
    const { db, schema, connect } = await createSchema();
    const client = await connect();
    const files = committedFiles();

    const first = await runMigrations(client, quiet);
    expect(first.applied).toEqual(files.map((file) => file.version));
    expect(first.skipped).toEqual([]);
    const applied = await getAppliedMigrations(client);
    expect(applied.map((row) => [row.version, row.checksum])).toEqual(
      files.map((file) => [file.version, file.checksum]),
    );
    expect((await migrationStatus(client)).map((row) => row.state)).toEqual(files.map(() => 'applied'));
    const afterFirst = await describeSchema(db, schema);

    const second = await runMigrations(client, quiet);
    expect(second.applied).toEqual([]);
    expect(second.pending).toEqual([]);
    expect(second.skipped).toEqual(files.map((file) => file.version));
    expect(await describeSchema(db, schema)).toEqual(afterFirst);
    const count = await db.query('SELECT COUNT(*)::int AS count FROM schema_migrations');
    expect(count.rows[0].count).toBe(files.length);
  });

  it('builds the same schema on an empty database as an existing deployment has', async () => {
    const existing = await createExistingDeployment();
    const fresh = await createSchema();
    await runMigrations(await fresh.connect(), quiet);

    const expected = await describeSchema(existing.db, existing.schema);
    expect(expected.columns.some((row: any) => row.column_name === 'anchor_ledger_key')).toBe(true);
    expect(expected.columns.some((row: any) => row.table_name === 'event_cursors')).toBe(true);
    expect(expected.columns.some((row: any) => row.table_name === 'anchor_mismatch_findings')).toBe(true);
    expect(await describeSchema(fresh.db, fresh.schema)).toEqual(expected);

    // The store's own startup DDL then finds nothing left to change.
    await new PostgresStorage(fresh.db).getAllInvoices();
    expect(await describeSchema(fresh.db, fresh.schema)).toEqual(expected);
  });

  it('changes nothing on an existing deployment, schema or rows', async () => {
    const { db, schema, connect } = await createExistingDeployment();
    const store = new PostgresStorage(db);
    const invoice = await store.createInvoice({
      sellerPublicKey: 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL',
      amount: 12.3456789,
      assetCode: 'XLM',
      memo: 'INV-MIGRATE-1',
      expiresAt: new Date(Date.now() + 60_000),
    } as any);
    const rowsBefore = await db.query('SELECT * FROM invoices ORDER BY id');
    const historyBefore = await db.query('SELECT * FROM invoice_status_history ORDER BY event_id');
    const schemaBefore = await describeSchema(db, schema);

    const client = await connect();
    const first = await runMigrations(client, quiet);
    expect(first.applied).toEqual(committedFiles().map((file) => file.version));
    const second = await runMigrations(client, quiet);
    expect(second.applied).toEqual([]);

    expect(await describeSchema(db, schema)).toEqual(schemaBefore);
    expect((await db.query('SELECT * FROM invoices ORDER BY id')).rows).toEqual(rowsBefore.rows);
    expect((await db.query('SELECT * FROM invoice_status_history ORDER BY event_id')).rows)
      .toEqual(historyBefore.rows);
    const stored = await db.query('SELECT amount::text AS amount FROM invoices WHERE id = $1', [invoice.id]);
    expect(stored.rows[0].amount).toBe('12.3456789');

    // The store keeps working on the migrated database.
    const paid = await new PostgresStorage(db).markAsPaid(invoice.id, 'a'.repeat(64), invoice.sellerPublicKey, {
      ledger: 10,
      paidAt: new Date(),
    });
    expect(paid?.status).toBe('PAID');
  });

  it('upgrades a database created from the legacy schema file the way the API did', async () => {
    const viaApi = await createExistingDeployment(legacySql);
    const viaMigrations = await createSchema();
    await viaMigrations.db.query(legacySql);
    await viaMigrations.db.query(
      `INSERT INTO invoices (seller_public_key, amount, memo, status)
       VALUES ('GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL', 5.5, 'LEGACY-1', 'PAID')`,
    );
    await runMigrations(await viaMigrations.connect(), quiet);

    expect(await describeSchema(viaMigrations.db, viaMigrations.schema))
      .toEqual(await describeSchema(viaApi.db, viaApi.schema));
    const kept = await viaMigrations.db.query("SELECT amount::text AS amount, status FROM invoices WHERE memo = 'LEGACY-1'");
    expect(kept.rows).toEqual([{ amount: '5.5000000', status: 'PAID' }]);
    // A paid invoice no longer blocks its memo, and a refund status is accepted.
    await viaMigrations.db.query(
      `INSERT INTO invoices (seller_public_key, amount, memo, status)
       VALUES ('GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL', 1, 'LEGACY-1', 'REFUNDED')`,
    );
  });

  it('loads db/seed.sql after migrating', async () => {
    const { db, connect } = await createSchema();
    await runMigrations(await connect(), quiet);
    await db.query(readFileSync(resolve(__dirname, '../../db/seed.sql'), 'utf8'));
    const seeded = await db.query('SELECT COUNT(*)::int AS count FROM invoices');
    expect(seeded.rows[0].count).toBeGreaterThan(0);
  });

  it('serialises concurrent runners so each file is applied once', async () => {
    const { db, connect } = await createSchema();
    const [one, two] = await Promise.all([
      runMigrations(await connect(), quiet),
      runMigrations(await connect(), quiet),
    ]);
    const files = committedFiles().map((file) => file.version);
    expect([...one.applied, ...two.applied].sort()).toEqual([...files].sort());
    const count = await db.query('SELECT COUNT(*)::int AS count FROM schema_migrations');
    expect(count.rows[0].count).toBe(files.length);
  });

  it('aborts on checksum drift and reports the drifted row', async () => {
    const { db, connect } = await createSchema();
    const client = await connect();
    await runMigrations(client, quiet);
    await db.query("UPDATE schema_migrations SET checksum = 'tampered' WHERE version = '0001_baseline'");

    await expect(runMigrations(client, quiet)).rejects.toThrow(/drift/i);
    const rows = await migrationStatus(client);
    expect(rows.find((row) => row.version === '0001_baseline')?.state).toBe('drift');
  });

  it('rolls back a failed migration and records nothing for it', async () => {
    const { connect } = await createSchema();
    const client = await connect();
    const dir = mkdtempSync(join(tmpdir(), 'quittance-migrations-'));
    try {
      writeFileSync(join(dir, '0001_create.sql'), 'CREATE TABLE partial_one (id int);');
      writeFileSync(
        join(dir, '0002_fail.sql'),
        'CREATE TABLE partial_two (id int);\nSELECT 1 / 0;\n',
      );
      await expect(
        runMigrations(client, { migrationsDir: dir, log: () => undefined }),
      ).rejects.toThrow(/0002_fail/);

      const applied = await getAppliedMigrations(client);
      expect(applied.map((row) => row.version)).toEqual(['0001_create']);
      const tables = await client.query(
        "SELECT TO_REGCLASS('partial_one') AS one, TO_REGCLASS('partial_two') AS two",
      );
      expect(tables.rows[0].one).toBeTruthy();
      expect(tables.rows[0].two).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
