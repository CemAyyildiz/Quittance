import { pool } from '../config/database';

export interface IngestCursorRecord {
  account: string;
  pagingToken: string;
  updatedAt: Date;
}

export interface IngestCursorStore {
  getCursor(account: string): Promise<string | null>;
  setCursor(account: string, pagingToken: string): Promise<void>;
  deleteCursor(account: string): Promise<void>;
  listCursors(): Promise<IngestCursorRecord[]>;
  clear?(): Promise<void> | void;
}

export class MemoryIngestCursorStore implements IngestCursorStore {
  private readonly cursors = new Map<string, IngestCursorRecord>();

  async getCursor(account: string): Promise<string | null> {
    return this.cursors.get(account)?.pagingToken ?? null;
  }

  async setCursor(account: string, pagingToken: string): Promise<void> {
    this.cursors.set(account, {
      account,
      pagingToken,
      updatedAt: new Date(),
    });
  }

  async deleteCursor(account: string): Promise<void> {
    this.cursors.delete(account);
  }

  async listCursors(): Promise<IngestCursorRecord[]> {
    return Array.from(this.cursors.values()).map((entry) => ({
      ...entry,
      updatedAt: new Date(entry.updatedAt),
    }));
  }

  clear(): void {
    this.cursors.clear();
  }
}

export class PostgresIngestCursorStore implements IngestCursorStore {
  private schemaReady: Promise<void> | null = null;

  private ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = pool
        .query(`
          CREATE TABLE IF NOT EXISTS ingest_cursors (
            account VARCHAR(56) PRIMARY KEY,
            paging_token VARCHAR(64) NOT NULL,
            updated_at TIMESTAMP NOT NULL DEFAULT NOW()
          );
        `)
        .then(() => undefined);
    }
    return this.schemaReady;
  }

  async getCursor(account: string): Promise<string | null> {
    await this.ensureSchema();
    const result = await pool.query(
      'SELECT paging_token FROM ingest_cursors WHERE account = $1',
      [account],
    );
    return result.rows[0]?.paging_token ?? null;
  }

  async setCursor(account: string, pagingToken: string): Promise<void> {
    await this.ensureSchema();
    await pool.query(
      `INSERT INTO ingest_cursors (account, paging_token, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (account)
       DO UPDATE SET paging_token = EXCLUDED.paging_token, updated_at = NOW()`,
      [account, pagingToken],
    );
  }

  async deleteCursor(account: string): Promise<void> {
    await this.ensureSchema();
    await pool.query('DELETE FROM ingest_cursors WHERE account = $1', [account]);
  }

  async listCursors(): Promise<IngestCursorRecord[]> {
    await this.ensureSchema();
    const result = await pool.query(
      'SELECT account, paging_token, updated_at FROM ingest_cursors ORDER BY account ASC',
    );
    return result.rows.map((row: any) => ({
      account: String(row.account),
      pagingToken: String(row.paging_token),
      updatedAt: new Date(row.updated_at),
    }));
  }
}

export const memoryIngestCursorStore = new MemoryIngestCursorStore();
export const postgresIngestCursorStore = new PostgresIngestCursorStore();
