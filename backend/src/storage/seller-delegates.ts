/**
 * seller_delegates store: maps a seller account to delegate accounts and roles.
 * Memory is used without DATABASE_URL; Postgres is used when it is set.
 */
import type { Pool } from 'pg';
import type { DelegateRole } from '../auth/seller-roles';
import { getConfig } from '../config/env';

/** Delegates one seller may grant. */
export const MAX_DELEGATES_PER_SELLER = 50;

export interface SellerDelegate {
  sellerAccount: string;
  delegateAccount: string;
  role: DelegateRole;
  createdAt: Date;
}

export interface SellerDelegateStore {
  upsert(sellerAccount: string, delegateAccount: string, role: DelegateRole): Promise<SellerDelegate>;
  list(sellerAccount: string): Promise<SellerDelegate[]>;
  get(sellerAccount: string, delegateAccount: string): Promise<SellerDelegate | undefined>;
  remove(sellerAccount: string, delegateAccount: string): Promise<boolean>;
  listForDelegate(delegateAccount: string): Promise<SellerDelegate[]>;
  count(sellerAccount: string): Promise<number>;
}

export class MemorySellerDelegateStore implements SellerDelegateStore {
  private rows = new Map<string, SellerDelegate>();

  private key(sellerAccount: string, delegateAccount: string): string {
    return `${sellerAccount}:${delegateAccount}`;
  }

  async upsert(sellerAccount: string, delegateAccount: string, role: DelegateRole): Promise<SellerDelegate> {
    const existing = this.rows.get(this.key(sellerAccount, delegateAccount));
    const row: SellerDelegate = {
      sellerAccount,
      delegateAccount,
      role,
      createdAt: existing?.createdAt ?? new Date(),
    };
    this.rows.set(this.key(sellerAccount, delegateAccount), row);
    return { ...row };
  }

  async list(sellerAccount: string): Promise<SellerDelegate[]> {
    return Array.from(this.rows.values())
      .filter((row) => row.sellerAccount === sellerAccount)
      .map((row) => ({ ...row }))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async get(sellerAccount: string, delegateAccount: string): Promise<SellerDelegate | undefined> {
    const row = this.rows.get(this.key(sellerAccount, delegateAccount));
    return row ? { ...row } : undefined;
  }

  async remove(sellerAccount: string, delegateAccount: string): Promise<boolean> {
    return this.rows.delete(this.key(sellerAccount, delegateAccount));
  }

  async listForDelegate(delegateAccount: string): Promise<SellerDelegate[]> {
    return Array.from(this.rows.values())
      .filter((row) => row.delegateAccount === delegateAccount)
      .map((row) => ({ ...row }));
  }

  async count(sellerAccount: string): Promise<number> {
    let count = 0;
    for (const row of this.rows.values()) if (row.sellerAccount === sellerAccount) count += 1;
    return count;
  }
}

// Kept in step with the seller_delegates table in db/schema.sql.
const DELEGATE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS seller_delegates (
    seller_account VARCHAR(56) NOT NULL,
    delegate_account VARCHAR(56) NOT NULL,
    role VARCHAR(16) NOT NULL CHECK (role IN ('viewer', 'operator', 'manager')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (seller_account, delegate_account)
  );
  CREATE INDEX IF NOT EXISTS idx_seller_delegates_delegate ON seller_delegates(delegate_account);
`;

export class PostgresSellerDelegateStore implements SellerDelegateStore {
  private schemaReady: Promise<void> | null = null;

  constructor(private readonly db: Pick<Pool, 'query'>) {}

  private ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.db.query(DELEGATE_SCHEMA_SQL).then(
        () => undefined,
        (error) => {
          this.schemaReady = null;
          throw error;
        },
      );
    }
    return this.schemaReady;
  }

  private mapRow(row: any): SellerDelegate {
    return {
      sellerAccount: row.seller_account,
      delegateAccount: row.delegate_account,
      role: row.role,
      createdAt: new Date(row.created_at),
    };
  }

  async upsert(sellerAccount: string, delegateAccount: string, role: DelegateRole): Promise<SellerDelegate> {
    await this.ensureSchema();
    const result = await this.db.query(
      `INSERT INTO seller_delegates (seller_account, delegate_account, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (seller_account, delegate_account)
       DO UPDATE SET role = EXCLUDED.role
       RETURNING *`,
      [sellerAccount, delegateAccount, role],
    );
    return this.mapRow(result.rows[0]);
  }

  async list(sellerAccount: string): Promise<SellerDelegate[]> {
    await this.ensureSchema();
    const result = await this.db.query(
      'SELECT * FROM seller_delegates WHERE seller_account = $1 ORDER BY created_at ASC',
      [sellerAccount],
    );
    return result.rows.map((row) => this.mapRow(row));
  }

  async get(sellerAccount: string, delegateAccount: string): Promise<SellerDelegate | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
      'SELECT * FROM seller_delegates WHERE seller_account = $1 AND delegate_account = $2',
      [sellerAccount, delegateAccount],
    );
    return result.rows[0] ? this.mapRow(result.rows[0]) : undefined;
  }

  async remove(sellerAccount: string, delegateAccount: string): Promise<boolean> {
    await this.ensureSchema();
    const result = await this.db.query(
      'DELETE FROM seller_delegates WHERE seller_account = $1 AND delegate_account = $2',
      [sellerAccount, delegateAccount],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async listForDelegate(delegateAccount: string): Promise<SellerDelegate[]> {
    await this.ensureSchema();
    const result = await this.db.query(
      'SELECT * FROM seller_delegates WHERE delegate_account = $1 ORDER BY created_at ASC',
      [delegateAccount],
    );
    return result.rows.map((row) => this.mapRow(row));
  }

  async count(sellerAccount: string): Promise<number> {
    await this.ensureSchema();
    const result = await this.db.query(
      'SELECT COUNT(*)::int AS count FROM seller_delegates WHERE seller_account = $1',
      [sellerAccount],
    );
    return result.rows[0]?.count ?? 0;
  }
}

let storeInstance: SellerDelegateStore | null = null;
let database: Pick<Pool, 'query'> | null = null;

/** The pool Postgres delegates use (server-mvp.ts passes config/database's pool). */
export function setSellerDelegateDatabase(db: Pick<Pool, 'query'>): void {
  database = db;
}

export function getSellerDelegateStore(): SellerDelegateStore {
  if (storeInstance) return storeInstance;
  if (getConfig().databaseUrl) {
    if (!database) throw new Error('DATABASE_URL is set but no delegate database pool was provided');
    storeInstance = new PostgresSellerDelegateStore(database);
  } else {
    storeInstance = new MemorySellerDelegateStore();
  }
  return storeInstance;
}

/** Replace the process store (for tests); null selects again on next use. */
export function setSellerDelegateStore(store: SellerDelegateStore | null): void {
  storeInstance = store;
}
