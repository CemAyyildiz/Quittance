import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertNoChecksumDrift,
  buildMigrationStatus,
  checksumSql,
  findChecksumDrift,
  loadMigrationFiles,
  runMigrations,
  type Queryable,
} from '../../db/migrate';

const committedFiles = () => loadMigrationFiles(resolve(__dirname, '../../db/migrations'));

describe('versioned SQL migrations (issue #1211)', () => {
  it('loads committed migrations in order with stable checksums', () => {
    const files = committedFiles();
    expect(files.map((file) => file.version)).toEqual([
      '0001_baseline',
      '0002_schema_fixes',
      '0003_invoice_store_parity',
      '0004_stroop_amounts',
      '20261222_seller_profiles',
    ]);
    for (const file of files) {
      expect(file.checksum).toBe(checksumSql(readFileSync(join(__dirname, '../../db/migrations', file.filename), 'utf8')));
      expect(file.checksum).toMatch(/^[0-9a-f]{64}$/);
    }
    // The final snapshot stays aligned with the last amount change.
    const schema = readFileSync(resolve(__dirname, '../../db/schema.sql'), 'utf8');
    expect(schema).toContain('amount NUMERIC(20, 0)');
    expect(schema).toContain('invoice_status_events');
    expect(schema).toContain('invoice_payments');
    expect(schema).toContain('schema_migrations');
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
      'applied', 'applied', 'pending', 'pending', 'pending',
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
    expect(result.pending).toContain('0004_stroop_amounts');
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
});
