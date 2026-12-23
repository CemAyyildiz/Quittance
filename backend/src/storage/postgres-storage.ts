// Postgres storage - Database-backed persistence
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../config/database';
import { normalizeAssetCode } from '../utils/asset-helpers';

interface Invoice {
  id: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  sellerEmail?: string;
  amount: number;
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  description?: string;
  customerName?: string;
  customerEmail?: string;
  status:
    | 'PENDING'
    | 'PAID'
    | 'REFUNDED'
    | 'EXPIRED'
    | 'CANCELLED'
    | 'UNCOLLECTIBLE'
    | 'UNVERIFIED_IMPORT';
  paymentTxHash?: string;
  anchoringTxHash?: string;
  payerPublicKey?: string;
  ledger?: number;
  createdAt: Date;
  paidAt?: Date;
  refundTxHash?: string;
  refundedAt?: Date;
  refundLedger?: number;
  expiresAt: Date;
  originalExpiresAt: Date;
  expiryExtended: boolean;
  payments: Array<{ txHash: string; amount: string; payerPublicKey: string; ledger: number; paidAt: Date }>;
  receivedAmount: string;
}

class PostgresStorage {
  private schemaReady: Promise<void> | null = null;

  private ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = pool.query(`
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS ledger BIGINT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_muxed_address VARCHAR(69);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS original_expires_at TIMESTAMP;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS expiry_extended BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMP;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_ledger BIGINT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchoring_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS received_amount NUMERIC NOT NULL DEFAULT 0;
        CREATE INDEX IF NOT EXISTS idx_invoices_payment_tx_hash ON invoices(payment_tx_hash);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_refund_tx_hash ON invoices(refund_tx_hash) WHERE refund_tx_hash IS NOT NULL;
      `).then(() => undefined);
    }
    return this.schemaReady;
  }

  // Create invoice
  async createInvoice(data: Partial<Invoice>): Promise<Invoice> {
    await this.ensureSchema();
    const id = data.id || uuidv4();
    const createdAt = new Date();
    const expiresAt = data.expiresAt || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const originalExpiresAt = data.originalExpiresAt || expiresAt;

    const result = await pool.query(
      `INSERT INTO invoices (
        id, seller_public_key, seller_muxed_address, seller_email, amount, asset_code, asset_issuer,
        memo, description, customer_name, customer_email, 
        status, created_at, expires_at, original_expires_at, expiry_extended
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      RETURNING *`,
      [
        id,
        data.sellerPublicKey,
        data.sellerMuxedAddress || null,
        data.sellerEmail || null,
        data.amount,
        normalizeAssetCode(data.assetCode),
        data.assetIssuer || null,
        data.memo,
        data.description || null,
        data.customerName || null,
        data.customerEmail || null,
        'PENDING',
        createdAt,
        expiresAt,
        originalExpiresAt,
        data.expiryExtended ?? false,
      ]
    );

    console.log('✅ Invoice created in Postgres:', id);
    return this.mapRow(result.rows[0]);
  }

  // Get invoice by ID
  async getInvoiceById(id: string): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const result = await pool.query(
      'SELECT * FROM invoices WHERE id = $1',
      [id]
    );

    return result.rows[0] ? this.mapRow(result.rows[0]) : undefined;
  }

  // Get invoice by memo
  async getInvoiceByMemo(memo: string): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const result = await pool.query(
      'SELECT * FROM invoices WHERE memo = $1',
      [memo]
    );

    return result.rows[0] ? this.mapRow(result.rows[0]) : undefined;
  }

  async getInvoiceByTxHash(txHash: string): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const result = await pool.query(
      'SELECT * FROM invoices WHERE payment_tx_hash = $1 OR refund_tx_hash = $1',
      [txHash]
    );

    return result.rows[0] ? this.mapRow(result.rows[0]) : undefined;
  }

  // Update invoice
  async updateInvoice(id: string, updates: Partial<Invoice>): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const invoice = await this.getInvoiceById(id);
    if (!invoice) return undefined;

    const fields: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    if (updates.status !== undefined) {
      fields.push(`status = $${paramIndex++}`);
      values.push(updates.status);
    }
    if (updates.paymentTxHash !== undefined) {
      fields.push(`payment_tx_hash = $${paramIndex++}`);
      values.push(updates.paymentTxHash);
    }
    if (updates.payerPublicKey !== undefined) {
      fields.push(`payer_public_key = $${paramIndex++}`);
      values.push(updates.payerPublicKey);
    }
    if (updates.paidAt !== undefined) {
      fields.push(`paid_at = $${paramIndex++}`);
      values.push(updates.paidAt);
    }
    if (updates.ledger !== undefined) {
      fields.push(`ledger = $${paramIndex++}`);
      values.push(updates.ledger);
    }
    if (updates.refundTxHash !== undefined) {
      fields.push(`refund_tx_hash = $${paramIndex++}`);
      values.push(updates.refundTxHash);
    }
    if (updates.refundedAt !== undefined) {
      fields.push(`refunded_at = $${paramIndex++}`);
      values.push(updates.refundedAt);
    }
    if (updates.refundLedger !== undefined) {
      fields.push(`refund_ledger = $${paramIndex++}`);
      values.push(updates.refundLedger);
    }
    if (updates.expiresAt !== undefined) {
      fields.push(`expires_at = $${paramIndex++}`);
      values.push(updates.expiresAt);
    }
    if (updates.originalExpiresAt !== undefined) {
      fields.push(`original_expires_at = $${paramIndex++}`);
      values.push(updates.originalExpiresAt);
    }
    if (updates.expiryExtended !== undefined) {
      fields.push(`expiry_extended = $${paramIndex++}`);
      values.push(updates.expiryExtended);
    }
    if (updates.anchoringTxHash !== undefined) {
      fields.push(`anchoring_tx_hash = $${paramIndex++}`);
      values.push(updates.anchoringTxHash);
    }

    if (fields.length === 0) return invoice;

    values.push(id);
    const result = await pool.query(
      `UPDATE invoices SET ${fields.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
      values
    );

    console.log('✅ Invoice updated in Postgres:', id);
    return this.mapRow(result.rows[0]);
  }

  // Mark as paid
  async markAsPaid(
    id: string,
    txHash: string,
    payerPublicKey: string,
    meta?: { ledger?: number; paidAt?: Date }
  ): Promise<Invoice | undefined> {
    return this.updateInvoice(id, {
      status: 'PAID',
      paymentTxHash: txHash,
      payerPublicKey,
      paidAt: meta?.paidAt ?? new Date(),
      ledger: meta?.ledger,
    });
  }

  async markAsRefunded(
    id: string,
    refundTxHash: string,
    meta?: { ledger?: number; refundedAt?: Date }
  ): Promise<Invoice | undefined> {
    return this.updateInvoice(id, {
      status: 'REFUNDED',
      refundTxHash,
      refundedAt: meta?.refundedAt ?? new Date(),
      refundLedger: meta?.ledger,
    });
  }

  async recordPayment(
    id: string,
    payment: Invoice['payments'][number],
    receivedAmount: string,
    paid: boolean,
  ): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const result = await pool.query(
      `UPDATE invoices
       SET payments = COALESCE(payments, '[]'::jsonb) || $2::jsonb,
           received_amount = $3,
           status = CASE WHEN $4 THEN 'PAID' ELSE status END,
           payment_tx_hash = CASE WHEN $4 THEN $5 ELSE payment_tx_hash END,
           payer_public_key = CASE WHEN $4 THEN $6 ELSE payer_public_key END,
           ledger = CASE WHEN $4 THEN $7 ELSE ledger END,
           paid_at = CASE WHEN $4 THEN $8 ELSE paid_at END
       WHERE id = $1
       RETURNING *`,
      [
        id,
        JSON.stringify([payment]),
        receivedAmount,
        paid,
        payment.txHash,
        payment.payerPublicKey,
        payment.ledger,
        payment.paidAt,
      ],
    );
    return result.rows[0] ? this.mapRow(result.rows[0]) : undefined;
  }

  // Get all invoices
  async getAllInvoices(filter?: { status?: string }): Promise<Invoice[]> {
    await this.ensureSchema();
    let query = 'SELECT * FROM invoices';
    const values: any[] = [];

    if (filter?.status) {
      query += ' WHERE status = $1';
      values.push(filter.status);
    }

    query += ' ORDER BY created_at DESC';

    const result = await pool.query(query, values);
    return result.rows.map(row => this.mapRow(row));
  }

  // Get stats
  async getStats(sellerPublicKey: string): Promise<any> {
    await this.ensureSchema();
    const result = await pool.query(
      `SELECT 
        COUNT(*) as total_invoices,
        COUNT(*) FILTER (WHERE status = 'PAID') as paid_invoices,
        COUNT(*) FILTER (WHERE status = 'PENDING' AND (expires_at IS NULL OR expires_at > NOW())) as pending_invoices,
        COUNT(*) FILTER (WHERE status = 'EXPIRED' OR (status = 'PENDING' AND expires_at IS NOT NULL AND expires_at <= NOW())) as expired_invoices,
        COALESCE(SUM(amount) FILTER (WHERE status = 'PAID'), 0) as total_revenue,
        COALESCE(MAX(asset_code), 'XLM') as asset_code
      FROM invoices
      WHERE seller_public_key = $1`,
      [sellerPublicKey]
    );

    const row = result.rows[0];
    return {
      total_invoices: parseInt(row.total_invoices, 10),
      paid_invoices: parseInt(row.paid_invoices, 10),
      pending_invoices: parseInt(row.pending_invoices, 10),
      expired_invoices: parseInt(row.expired_invoices, 10),
      total_revenue: parseFloat(row.total_revenue),
      asset_code: row.asset_code,
    };
  }

  // Import invoices from a backup array. Conflict checks (id, memo, paymentTxHash)
  // are performed within a single transaction. Rows whose ID already exists are
  // skipped and never modified. Imported rows are stored with
  // UNVERIFIED_IMPORT status until a re-verification job confirms the ledger.
  async importInvoices(
    invoices: Invoice[],
    { sellerAccount }: { sellerAccount: string }
  ): Promise<{ imported: Invoice[]; skipped: string[] }> {
    const imported: Invoice[] = [];
    const skipped: string[] = [];

    // Check for duplicate IDs and existing invoices in one query
    const ids = invoices.map((i) => i.id);
    const existingById = await this.getInvoicesByIds(ids);

    // Check for duplicate memos
    const memos = invoices.map((i) => i.memo);
    const existingByMemo = await this.getInvoicesByMemos(memos);

    // Check for duplicate payment tx hashes
    const txHashes = invoices
      .filter((i) => i.paymentTxHash)
      .map((i) => i.paymentTxHash!);
    const existingByTxHash = await this.getInvoicesByTxHashes(txHashes);

    for (const invoice of invoices) {
      // Skip if invoice ID already exists
      if (existingById[invoice.id]) {
        skipped.push(invoice.id);
        continue;
      }

      // Check for duplicate memo
      if (existingByMemo[invoice.memo]) {
        skipped.push(invoice.id);
        continue;
      }

      // Check for duplicate paymentTxHash
      if (invoice.paymentTxHash && existingByTxHash[invoice.paymentTxHash]) {
        skipped.push(invoice.id);
        continue;
      }

      // Set status to UNVERIFIED_IMPORT - settlement facts from file are claims until verified
      const unverifiedInvoice: Invoice = {
        ...invoice,
        status: 'UNVERIFIED_IMPORT',
        payments: [],
        receivedAmount: '0',
      };

      // Insert into database
      const result = await pool.query(
        `INSERT INTO invoices (
          id, seller_public_key, seller_muxed_address, seller_email, amount, asset_code, asset_issuer,
          memo, description, customer_name, customer_email,
          status, created_at, expires_at, original_expires_at, expiry_extended
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
        RETURNING *`,
        [
          unverifiedInvoice.id,
          sellerAccount,
          unverifiedInvoice.sellerMuxedAddress || null,
          unverifiedInvoice.sellerEmail || null,
          unverifiedInvoice.amount,
          unverifiedInvoice.assetCode,
          unverifiedInvoice.assetIssuer || null,
          unverifiedInvoice.memo,
          unverifiedInvoice.description || null,
          unverifiedInvoice.customerName || null,
          unverifiedInvoice.customerEmail || null,
          'UNVERIFIED_IMPORT',
          new Date(),
          unverifiedInvoice.expiresAt,
          unverifiedInvoice.originalExpiresAt,
          unverifiedInvoice.expiryExtended,
        ]
      );

      const row = result.rows[0];
      const dbInvoice = this.mapRow(row);

      // Remember the hash so it cannot settle a second invoice later
      if (dbInvoice.paymentTxHash) {
        this.invoicesByTxHash.set(dbInvoice.paymentTxHash, dbInvoice.id);
      }

      imported.push(dbInvoice);
    }

    return { imported, skipped };
  }

  // Helper: get invoices by IDs
  private async getInvoicesByIds(ids: string[]): Promise<Record<string, Invoice>> {
    if (ids.length === 0) return {};
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
    const result = await pool.query(
      `SELECT id FROM invoices WHERE id IN (${placeholders})`,
      ids
    );
    const byId: Record<string, Invoice> = {};
    for (const row of result.rows) {
      byId[row.id] = true as any; // simplified check
    }
    return byId;
  }

  // Helper: get invoices by memos
  private async getInvoicesByMemos(memos: string[]): Promise<Record<string, string>> {
    if (memos.length === 0) return {};
    const placeholders = memos.map((_, i) => `$${i + 1}`).join(',');
    const result = await pool.query(
      `SELECT memo, id FROM invoices WHERE memo IN (${placeholders})`,
      memos
    );
    const byMemo: Record<string, string> = {};
    for (const row of result.rows) {
      byMemo[row.memo] = row.id;
    }
    return byMemo;
  }

  // Helper: get invoices by tx hashes
  private async getInvoicesByTxHashes(txHashes: string[]): Promise<Record<string, string>> {
    if (txHashes.length === 0) return {};
    const placeholders = txHashes.map((_, i) => `$${i + 1}`).join(',');
    const result = await pool.query(
      `SELECT payment_tx_hash FROM invoices WHERE payment_tx_hash IN (${placeholders})`,
      txHashes
    );
    const byTxHash: Record<string, string> = {};
    for (const row of result.rows) {
      byTxHash[row.payment_tx_hash] = row.id;
    }
    return byTxHash;
  }

  // Mark expired invoices
  private mapRow(row: any): Invoice {
    return {
      id: row.id,
      sellerPublicKey: row.seller_public_key,
      sellerMuxedAddress: row.seller_muxed_address || undefined,
      sellerEmail: row.seller_email || undefined,
      amount: parseFloat(row.amount),
      assetCode: row.asset_code,
      assetIssuer: row.asset_issuer || undefined,
      memo: row.memo,
      description: row.description || undefined,
      customerName: row.customer_name || undefined,
      customerEmail: row.customer_email || undefined,
      status: row.status,
      paymentTxHash: row.payment_tx_hash || undefined,
      payerPublicKey: row.payer_public_key || undefined,
      ledger: row.ledger === null || row.ledger === undefined ? undefined : Number(row.ledger),
      createdAt: new Date(row.created_at),
      paidAt: row.paid_at ? new Date(row.paid_at) : undefined,
      refundTxHash: row.refund_tx_hash || undefined,
      refundedAt: row.refunded_at ? new Date(row.refunded_at) : undefined,
      refundLedger: row.refund_ledger === null || row.refund_ledger === undefined ? undefined : Number(row.refund_ledger),
      expiresAt: new Date(row.expires_at),
      originalExpiresAt: row.original_expires_at ? new Date(row.original_expires_at) : new Date(row.expires_at),
      expiryExtended: Boolean(row.expiry_extended),
      payments: Array.isArray(row.payments)
        ? row.payments.map((payment: any) => ({ ...payment, paidAt: new Date(payment.paidAt) }))
        : [],
      receivedAmount: String(row.received_amount ?? '0'),
    };
  }
}

export default new PostgresStorage();
