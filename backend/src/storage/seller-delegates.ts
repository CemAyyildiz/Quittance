/**
 * seller_delegates store: maps a seller account to delegate accounts and roles.
 * Memory is used without DATABASE_URL; Postgres is used when it is set.
 */
import { pool } from '../config/database';
import type { DelegateRole } from '../auth/seller-roles';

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
  clear(): Promise<void> | void;
}

class MemorySellerDelegateStore implements SellerDelegateStore {
  private rows = new Map<string, SellerDelegate>();

  private key(sellerAccount: string, delegateAccount: string): string {
    return `${sellerAccount}:${delegateAccount}`;
  }

  async upsert(sellerAccount: string, delegateAccount: string, role: DelegateRole): Promise<SellerDelegate> {
    const row: SellerDelegate = {
      sellerAccount,
      delegateAccount,
      role,
      createdAt: new Date(),
    };
    this.rows.set(this.key(sellerAccount, delegateAccount), row);
    return { ...row };
  }

  async list(sellerAccount: string): Promise<SellerDelegate[]> {
    return Array.from(this.rows.values())
      .filter((row) => row.sellerAccount === sellerAccount)
      .map((row) => ({ ...row, createdAt: new Date(row.createdAt) }))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async get(sellerAccount: string, delegateAccount: string): Promise<SellerDelegate | undefined> {
    const row = this.rows.get(this.key(sellerAccount, delegateAccount));
    return row ? { ...row, createdAt: new Date(row.createdAt) } : undefined;
  }

  async remove(sellerAccount: string, delegateAccount: string): Promise<boolean> {
    return this.rows.delete(this.key(sellerAccount, delegateAccount));
  }

  async listForDelegate(delegateAccount: string): Promise<SellerDelegate[]> {
    return Array.from(this.rows.values())
      .filter((row) => row.delegateAccount === delegateAccount)
      .map((row) => ({ ...row, createdAt: new Date(row.createdAt) }));
  }

  clear(): void {
    this.rows.clear();
  }
}

class PostgresSellerDelegateStore implements SellerDelegateStore {
  private schemaReady: Promise<void> | null = null;

  private ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = pool.query(`
        CREATE TABLE IF NOT EXISTS seller_delegates (
          seller_account VARCHAR(56) NOT NULL,
          delegate_account VARCHAR(56) NOT NULL,
          role VARCHAR(16) NOT NULL CHECK (role IN ('viewer', 'operator', 'manager')),
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          PRIMARY KEY (seller_account, delegate_account)
        );
        CREATE INDEX IF NOT EXISTS idx_seller_delegates_delegate
          ON seller_delegates(delegate_account);
      `).then(() => undefined);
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
    const result = await pool.query(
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
    const result = await pool.query(
      'SELECT * FROM seller_delegates WHERE seller_account = $1 ORDER BY created_at ASC',
      [sellerAccount],
    );
    return result.rows.map((row) => this.mapRow(row));
  }

  async get(sellerAccount: string, delegateAccount: string): Promise<SellerDelegate | undefined> {
    await this.ensureSchema();
    const result = await pool.query(
      'SELECT * FROM seller_delegates WHERE seller_account = $1 AND delegate_account = $2',
      [sellerAccount, delegateAccount],
    );
    return result.rows[0] ? this.mapRow(result.rows[0]) : undefined;
  }

  async remove(sellerAccount: string, delegateAccount: string): Promise<boolean> {
    await this.ensureSchema();
    const result = await pool.query(
      'DELETE FROM seller_delegates WHERE seller_account = $1 AND delegate_account = $2',
      [sellerAccount, delegateAccount],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async listForDelegate(delegateAccount: string): Promise<SellerDelegate[]> {
    await this.ensureSchema();
    const result = await pool.query(
      'SELECT * FROM seller_delegates WHERE delegate_account = $1 ORDER BY created_at ASC',
      [delegateAccount],
    );
    return result.rows.map((row) => this.mapRow(row));
  }

  async clear(): Promise<void> {
    await this.ensureSchema();
    await pool.query('DELETE FROM seller_delegates');
  }
}

const memoryStore = new MemorySellerDelegateStore();
const postgresStore = new PostgresSellerDelegateStore();

export function getSellerDelegateStore(): SellerDelegateStore {
  return process.env.DATABASE_URL ? postgresStore : memoryStore;
}

export function resetSellerDelegateStore(): void {
  memoryStore.clear();
}
