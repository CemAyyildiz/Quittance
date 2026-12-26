import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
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
const DB_URL = process.env.DATABASE_URL ?? process.env.INVOICE_TEST_DATABASE_URL;
const describeWithDatabase = DB_URL ? describe : describe.skip;

describe('versioned SQL migrations (issue #1211)', () => {
  it('loads committed migrations in order with stable checksums', () => {
    const files = committedFiles();
    expect(files.map((file) => file.version)).toEqual([
      '0001_baseline',
      '0002_schema_fixes',
      '0003_invoice_store_parity',
      '0004_stroop_amounts',
      '0005_invoice_timestamps_utc',
      '0006_main_store_parity',
      '0007_partial_refunds',
      '001_webhook_outbox_and_destinations',
      '20261222_seller_profiles',
    ]);
    for (const file of files) {
      expect(file.checksum).toBe(checksumSql(readFileSync(join(__dirname, '../../db/migrations', file.filename), 'utf8')));
      expect(file.checksum).toMatch(/^[0-9a-f]{64}$/);
    }
    // The final snapshot stays aligned with the last amount and timestamp changes.
    const schema = readFileSync(resolve(__dirname, '../../db/schema.sql'), 'utf8');
    expect(schema).toContain('amount NUMERIC(20, 0)');
    expect(schema).toContain('created_at TIMESTAMPTZ DEFAULT NOW()');
    expect(schema).toContain('invoice_status_events');
    expect(schema).toContain('invoice_payments');
    expect(schema).toContain('schema_migrations');
    for (const file of files) {
      // Each file runs inside the runner's transaction, so it must not commit itself.
      expect(file.sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
    }
  });

  it('detects checksum drift and reports status', () => {
    const files = committedFiles();
    const applied = files.slice(0, 2).map((file) => ({
      version: file.version,
      checksum: file.version === '0002_schema_fixes' ? 'deadbeef' : file.checksum,
      applied_at: new Date(),
    }));
    const drift = findChecksumDrift(files, applied);
    expect(drift).toHaveLength(1);
    expect(drift[0].file.version).toBe('0002_schema_fixes');
    expect(() => assertNoChecksumDrift(files, applied)).toThrow(/drift/i);

    const status = buildMigrationStatus(files, files.slice(0, 2).map((file) => ({
      version: file.version,
      checksum: file.checksum,
      applied_at: new Date(),
    })));
    expect(status.map((row) => row.state)).toEqual([
      'applied', 'applied', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending',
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
    expect(result.pending).toContain('0005_invoice_timestamps_utc');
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
  const pools: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (pools.length > 0) await pools.pop()!();
  });

  async function createSchema() {
    const schema = 'migration_test_' + randomUUID().replaceAll('-', '');
    const admin = new Pool({ connectionString: DB_URL, connectionTimeoutMillis: 5_000 });
    // Run every session in a non-UTC zone so timestamp round-trips are tested.
    const db = new Pool({
      connectionString: DB_URL,
      options: `-c search_path=${schema} -c TimeZone=America/New_York`,
      connectionTimeoutMillis: 5_000,
    });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const close = async () => {
      await db.end();
      try {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await admin.end();
      }
    };
    pools.push(close);
    return { db, close };
  }

  it('applies fresh migrations, reruns as a no-op, and loads the seed', async () => {
    const { db } = await createSchema();
    const files = committedFiles();
    const first = await runMigrations(db, { log: () => undefined });
    expect(first.applied).toEqual(files.map((file) => file.version));
    expect(first.skipped).toEqual([]);
    expect(first.pending).toEqual([]);

    const applied = await getAppliedMigrations(db);
    expect(applied.map((row) => row.version)).toEqual(files.map((file) => file.version));
    expect(applied.map((row) => row.checksum)).toEqual(files.map((file) => file.checksum));
    expect((await migrationStatus(db)).map((row) => row.state)).toEqual(files.map(() => 'applied'));

    const second = await runMigrations(db, { log: () => undefined });
    expect(second.applied).toEqual([]);
    expect(second.pending).toEqual([]);
    expect(second.skipped).toEqual(files.map((file) => file.version));
    const count = await db.query('SELECT COUNT(*)::int AS count FROM schema_migrations');
    expect(count.rows[0].count).toBe(files.length);

    await db.query(readFileSync(resolve(__dirname, '../../db/seed.sql'), 'utf8'));
    const seeded = await db.query("SELECT amount::text AS amount FROM invoices WHERE memo = 'INV-DEMO-001'");
    expect(seeded.rows[0].amount).toBe('1005000000');
  });

  it('aborts on checksum drift and reports the drifted row', async () => {
    const { db } = await createSchema();
    await runMigrations(db, { log: () => undefined });
    await db.query("UPDATE schema_migrations SET checksum = 'tampered' WHERE version = '0002_schema_fixes'");

    await expect(runMigrations(db, { log: () => undefined })).rejects.toThrow(/drift/i);
    const rows = await migrationStatus(db);
    expect(rows.find((row) => row.version === '0002_schema_fixes')?.state).toBe('drift');
  });

  it('upgrades a database created from the legacy schema file', async () => {
    const { db } = await createSchema();
    await db.query(readFileSync(resolve(__dirname, 'fixtures/legacy-schema.sql'), 'utf8'));

    // Simulate the old status check (without REFUNDED), the unconditional memo
    // uniqueness, and the runtime columns/history table added by the old
    // PostgresStorage.ensureSchema() on an existing database.
    await db.query(`
      ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_status_check;
      ALTER TABLE invoices ADD CONSTRAINT invoices_status_check
        CHECK (status IN ('PENDING', 'PAID', 'EXPIRED', 'CANCELLED', 'UNCOLLECTIBLE'));
      DROP INDEX IF EXISTS idx_invoices_pending_memo;
      ALTER TABLE invoices ADD CONSTRAINT invoices_memo_key UNIQUE (memo);
      ALTER TABLE invoices ADD COLUMN IF NOT EXISTS ledger BIGINT;
      ALTER TABLE invoices ADD COLUMN IF NOT EXISTS original_expires_at TIMESTAMP;
      ALTER TABLE invoices ADD COLUMN IF NOT EXISTS expiry_extended BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_tx_hash VARCHAR(64);
      ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMP;
      ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_ledger BIGINT;
      ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchoring_tx_hash VARCHAR(64);
      ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE invoices ADD COLUMN IF NOT EXISTS received_amount NUMERIC NOT NULL DEFAULT 0;
      ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payees JSONB;
      CREATE TABLE IF NOT EXISTS invoice_status_history (
        event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        occurred_at TIMESTAMPTZ NOT NULL,
        tx_hash TEXT
      );
    `);
    const legacyId = randomUUID();
    await db.query(
      `INSERT INTO invoices
         (id, seller_public_key, amount, memo, status, created_at, expires_at, payments, metadata)
       VALUES ($1, 'GSELLER', 12.3456789, 'LEGACY-1', 'PENDING',
               '2026-01-15 10:30:00', '2026-02-15 10:30:00',
               '[{"txHash":"p1","amount":"1.5","payerPublicKey":"GPAYER","ledger":10,"paidAt":"2026-01-15T11:00:00Z"}]'::jsonb,
               '{"lineItems":[{"label":"Work","quantity":1,"unitPrice":"12.3456789"}]}'::jsonb)`,
      [legacyId],
    );
    await db.query(
      `INSERT INTO invoice_status_history (invoice_id, status, occurred_at, tx_hash)
       VALUES ($1, 'CREATED', '2026-01-15T10:30:00Z', NULL)`,
      [legacyId],
    );

    const result = await runMigrations(db, { log: () => undefined });
    expect(result.applied).toEqual(committedFiles().map((file) => file.version));

    const row = await db.query(
      `SELECT amount::text AS amount, received_amount::text AS received_amount,
              created_at, expires_at, payments, metadata
       FROM invoices WHERE id = $1`,
      [legacyId],
    );
    expect(row.rows[0].amount).toBe('123456789');
    expect(row.rows[0].received_amount).toBe('0');
    expect(row.rows[0].created_at.toISOString()).toBe('2026-01-15T10:30:00.000Z');
    expect(row.rows[0].expires_at.toISOString()).toBe('2026-02-15T10:30:00.000Z');
    expect(row.rows[0].payments[0].amount).toBe('15000000');
    expect(row.rows[0].metadata.lineItems[0].unitPrice).toBe('123456789');
    const movedPayments = await db.query(
      'SELECT tx_hash, amount::text AS amount FROM invoice_payments WHERE invoice_id = $1',
      [legacyId],
    );
    expect(movedPayments.rows).toEqual([{ tx_hash: 'p1', amount: '15000000' }]);

    const history = await db.query(
      'SELECT status FROM invoice_status_events WHERE invoice_id = $1 ORDER BY event_id',
      [legacyId],
    );
    expect(history.rows.map((event) => event.status)).toContain('CREATED');

    // The status check accepts REFUNDED and a memo is free again once not pending.
    await db.query("UPDATE invoices SET status = 'REFUNDED' WHERE id = $1", [legacyId]);
    await db.query(
      `INSERT INTO invoices (seller_public_key, amount, memo, status)
       VALUES ('GSELLER', 10000000, 'LEGACY-1', 'PENDING')`,
    );
    await db.query(
      `INSERT INTO invoices (seller_public_key, amount, memo, status, payment_tx_hash)
       VALUES ('GSELLER', 10000000, 'LEGACY-2', 'PAID', $1)`,
      ['a'.repeat(64)],
    );
    await expect(db.query(
      `INSERT INTO invoices (seller_public_key, amount, memo, status, payment_tx_hash)
       VALUES ('GSELLER', 10000000, 'LEGACY-3', 'PAID', $1)`,
      ['a'.repeat(64)],
    )).rejects.toThrow(/duplicate key/i);
  });

  it('keeps 0004 safe to run twice and does not touch already converted rows', async () => {
    const { db } = await createSchema();
    const dir = mkdtempSync(join(tmpdir(), 'quittance-stroops-'));
    try {
      for (const name of [
        '0001_baseline.sql',
        '0002_schema_fixes.sql',
        '0003_invoice_store_parity.sql',
      ]) {
        writeFileSync(
          join(dir, name),
          readFileSync(resolve(__dirname, '../../db/migrations', name), 'utf8'),
        );
      }
      await runMigrations(db, { migrationsDir: dir, log: () => undefined });
      const id = randomUUID();
      await db.query(
        `INSERT INTO invoices
           (id, seller_public_key, amount, received_amount, memo, status, payments, metadata)
         VALUES ($1, 'GSELLER', 12.3456789, 1.5, 'IDEMPOTENT-1', 'PENDING',
                 '[{"txHash":"p1","amount":"1.5","payerPublicKey":"GPAYER","ledger":10,"paidAt":"2026-01-15T11:00:00Z"}]'::jsonb,
                 '{"lineItems":[{"label":"Work","quantity":1,"unitPrice":"12.3456789"}]}'::jsonb)`,
        [id],
      );

      const sql = readFileSync(resolve(__dirname, '../../db/migrations/0004_stroop_amounts.sql'), 'utf8');
      await db.query(sql);
      await db.query(sql);

      const row = await db.query(
        `SELECT amount::text AS amount, received_amount::text AS received_amount, payments, metadata
         FROM invoices WHERE id = $1`,
        [id],
      );
      expect(row.rows[0].amount).toBe('123456789');
      expect(row.rows[0].received_amount).toBe('15000000');
      expect(row.rows[0].payments[0].amount).toBe('15000000');
      expect(row.rows[0].metadata.lineItems[0].unitPrice).toBe('123456789');
      const moved = await db.query(
        'SELECT amount::text AS amount FROM invoice_payments WHERE invoice_id = $1',
        [id],
      );
      expect(moved.rows).toEqual([{ amount: '15000000' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back a failed migration and records nothing for it', async () => {
    const { db } = await createSchema();
    const dir = mkdtempSync(join(tmpdir(), 'quittance-migrations-'));
    try {
      writeFileSync(join(dir, '0001_create.sql'), 'CREATE TABLE partial_one (id int);');
      writeFileSync(
        join(dir, '0002_fail.sql'),
        'CREATE TABLE partial_two (id int);\nSELECT 1 / 0;\n',
      );
      await expect(
        runMigrations(db, { migrationsDir: dir, log: () => undefined }),
      ).rejects.toThrow(/0002_fail/);

      const applied = await getAppliedMigrations(db);
      expect(applied.map((row) => row.version)).toEqual(['0001_create']);
      const tables = await db.query(
        "SELECT TO_REGCLASS('partial_one') AS one, TO_REGCLASS('partial_two') AS two",
      );
      expect(tables.rows[0].one).toBeTruthy();
      expect(tables.rows[0].two).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
