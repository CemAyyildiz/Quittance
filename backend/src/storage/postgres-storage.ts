// Postgres storage - Database-backed persistence
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../config/database';
import { normalizeAssetCode } from '../utils/asset-helpers';
import { isSimulatedPayer } from '../utils/payer-lookup';
import logger from '../utils/log';
import invoiceEvents from '../events/invoice-event-bus';

import type { Invoice, StatusEvent, StatusEventStatus, UnmatchedPayment } from './memory-storage';

export class PostgresStorage {
  constructor(private readonly db: Pick<typeof pool, 'query'> = pool) {}
  private schemaReady: Promise<void> | null = null;

  private ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.db.query(`
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sponsorship_enabled BOOLEAN NOT NULL DEFAULT false;
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conrelid = 'invoices'::regclass AND conname = 'invoices_status_check'
              AND pg_get_constraintdef(oid) NOT LIKE '%CLAIMABLE%'
          ) THEN
            ALTER TABLE invoices DROP CONSTRAINT invoices_status_check;
            ALTER TABLE invoices ADD CONSTRAINT invoices_status_check
              CHECK (status IN ('PENDING', 'PAID', 'CLAIMABLE', 'REFUNDED', 'EXPIRED', 'CANCELLED', 'UNCOLLECTIBLE'));
          END IF;
        END
        $$;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_pending_memo ON invoices(memo) WHERE status = 'PENDING';
        ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_memo_key;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS ledger BIGINT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_muxed_address VARCHAR(69);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS original_expires_at TIMESTAMP;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS expiry_extended BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMP;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_ledger BIGINT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_balance_id TEXT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claim_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_reclaim_at TIMESTAMPTZ;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_reclaimed_at TIMESTAMPTZ;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchoring_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS received_amount NUMERIC NOT NULL DEFAULT 0;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS fee_sponsorship_enabled BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payees JSONB;
        CREATE TABLE IF NOT EXISTS invoice_status_history (
          event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
          status TEXT NOT NULL,
          occurred_at TIMESTAMPTZ NOT NULL,
          tx_hash TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_invoice_status_history_invoice
          ON invoice_status_history(invoice_id, occurred_at, event_id);
        CREATE TABLE IF NOT EXISTS unmatched_payments (
          id UUID PRIMARY KEY, seller_public_key TEXT NOT NULL, tx_hash VARCHAR(64) NOT NULL UNIQUE,
          ledger BIGINT NOT NULL, payer_public_key TEXT NOT NULL, asset_code TEXT NOT NULL, asset_issuer TEXT,
          amount NUMERIC NOT NULL, memo TEXT, invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
          reason TEXT NOT NULL CHECK (reason IN ('overpaid', 'wrong-asset', 'late', 'invoice-closed', 'unknown-memo')),
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'refunded', 'dismissed', 'applied')),
          resolution_note TEXT, refund_tx_hash VARCHAR(64), created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), resolved_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS idx_unmatched_payments_seller_created
          ON unmatched_payments(seller_public_key, created_at DESC, id DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_unmatched_payments_refund_hash
          ON unmatched_payments(refund_tx_hash) WHERE refund_tx_hash IS NOT NULL;
        CREATE OR REPLACE FUNCTION record_invoice_status() RETURNS TRIGGER AS $$
        BEGIN
          IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
            INSERT INTO invoice_status_history (invoice_id, status, occurred_at, tx_hash)
            VALUES (
              NEW.id,
              CASE NEW.status WHEN 'PENDING' THEN 'CREATED' WHEN 'CANCELLED' THEN 'VOIDED' ELSE NEW.status END,
              clock_timestamp(),
              CASE WHEN NEW.status = 'PAID' THEN COALESCE(NEW.claim_tx_hash, NEW.payment_tx_hash)
                   WHEN NEW.status = 'CLAIMABLE' THEN NEW.payment_tx_hash
                   WHEN NEW.status = 'EXPIRED' THEN NEW.claim_tx_hash
                   WHEN NEW.status = 'REFUNDED' THEN NEW.refund_tx_hash END
            );
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_trigger WHERE tgrelid = 'invoices'::regclass
              AND tgname = 'invoice_status_history_write'
          ) THEN
            CREATE TRIGGER invoice_status_history_write AFTER INSERT OR UPDATE OF status ON invoices
              FOR EACH ROW EXECUTE FUNCTION record_invoice_status();
          END IF;
        END
        $$;
        CREATE INDEX IF NOT EXISTS idx_invoices_payment_tx_hash ON invoices(payment_tx_hash);
        CREATE INDEX IF NOT EXISTS idx_invoices_payer_public_key ON invoices(payer_public_key);
        CREATE INDEX IF NOT EXISTS idx_invoices_payments_gin ON invoices USING GIN (payments jsonb_path_ops);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_refund_tx_hash ON invoices(refund_tx_hash) WHERE refund_tx_hash IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_claim_tx_hash ON invoices(claim_tx_hash) WHERE claim_tx_hash IS NOT NULL;
      `).then(() => undefined).catch((error) => {
        // Do not cache a failed setup: the next call tries again.
        this.schemaReady = null;
        throw error;
      });
    }
    return this.schemaReady;
  }

  async recordUnmatchedPayment(data: Omit<UnmatchedPayment, 'id' | 'status' | 'createdAt'>): Promise<UnmatchedPayment> {
    await this.ensureSchema();
    const result = await this.db.query(
      `INSERT INTO unmatched_payments (id, seller_public_key, tx_hash, ledger, payer_public_key, asset_code, asset_issuer, amount, memo, invoice_id, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (tx_hash) DO UPDATE SET tx_hash = EXCLUDED.tx_hash RETURNING *`,
      [uuidv4(), data.sellerPublicKey, data.txHash, data.ledger, data.payerPublicKey, data.assetCode, data.assetIssuer ?? null, data.amount, data.memo ?? null, data.invoiceId ?? null, data.reason],
    );
    return this.mapUnmatchedPayment(result.rows[0]);
  }

  async listUnmatchedPayments(sellerPublicKey: string, limit = 50, offset = 0, invoiceId?: string): Promise<UnmatchedPayment[]> {
    await this.ensureSchema();
    const result = await this.db.query(
      'SELECT * FROM unmatched_payments WHERE seller_public_key = $1 AND ($2::uuid IS NULL OR invoice_id = $2) ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4',
      [sellerPublicKey, invoiceId ?? null, Math.min(101, Math.max(1, Math.floor(limit))), Math.max(0, Math.floor(offset))],
    );
    return result.rows.map((row) => this.mapUnmatchedPayment(row));
  }

  async countUnmatchedPayments(sellerPublicKey: string, invoiceId?: string): Promise<{ total: number; open: number }> {
    await this.ensureSchema();
    const result = await this.db.query(
      `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'open')::int AS open
       FROM unmatched_payments WHERE seller_public_key = $1 AND ($2::uuid IS NULL OR invoice_id = $2)`,
      [sellerPublicKey, invoiceId ?? null],
    );
    return { total: Number(result.rows[0]?.total ?? 0), open: Number(result.rows[0]?.open ?? 0) };
  }

  async getUnmatchedPayment(id: string, sellerPublicKey: string): Promise<UnmatchedPayment | undefined> {
    await this.ensureSchema();
    const result = await this.db.query('SELECT * FROM unmatched_payments WHERE id = $1 AND seller_public_key = $2', [id, sellerPublicKey]);
    return result.rows[0] ? this.mapUnmatchedPayment(result.rows[0]) : undefined;
  }

  async resolveUnmatchedPayment(id: string, sellerPublicKey: string, resolution: { status: 'refunded' | 'dismissed' | 'applied'; note?: string; refundTxHash?: string }): Promise<UnmatchedPayment | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
      `UPDATE unmatched_payments SET status = $3, resolution_note = $4, refund_tx_hash = $5, resolved_at = clock_timestamp()
       WHERE id = $1 AND seller_public_key = $2 AND status = 'open' RETURNING *`,
      [id, sellerPublicKey, resolution.status, resolution.note ?? null, resolution.refundTxHash ?? null],
    );
    return result.rows[0] ? this.mapUnmatchedPayment(result.rows[0]) : undefined;
  }

  async applyUnmatchedPayment(id: string, sellerPublicKey: string): Promise<{ invoice: Invoice; unmatchedPayment: UnmatchedPayment } | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
      `WITH candidate AS (
         SELECT u.id AS unmatched_id, i.id AS invoice_id, u.tx_hash, u.payer_public_key, u.ledger, u.amount, u.created_at
         FROM unmatched_payments u JOIN invoices i ON i.id = u.invoice_id
         WHERE u.id = $1 AND u.seller_public_key = $2 AND u.status = 'open' AND u.reason = 'late'
           AND i.seller_public_key = $2 AND i.status IN ('PENDING', 'EXPIRED')
           AND i.amount - i.received_amount = u.amount
           AND i.asset_code = u.asset_code AND COALESCE(i.asset_issuer, '') = COALESCE(u.asset_issuer, '')
           AND NOT EXISTS (SELECT 1 FROM invoices used WHERE used.payment_tx_hash = u.tx_hash OR used.refund_tx_hash = u.tx_hash)
         FOR UPDATE OF u, i
       ), updated_invoice AS (
         UPDATE invoices i SET payments = COALESCE(i.payments, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
             'txHash', c.tx_hash, 'amount', c.amount::text, 'payerPublicKey', c.payer_public_key, 'ledger', c.ledger, 'paidAt', c.created_at)),
           received_amount = i.received_amount + c.amount, status = 'PAID', payment_tx_hash = c.tx_hash,
           payer_public_key = c.payer_public_key, ledger = c.ledger, paid_at = c.created_at
         FROM candidate c WHERE i.id = c.invoice_id RETURNING i.*
       ), updated_entry AS (
         UPDATE unmatched_payments u SET status = 'applied', resolved_at = clock_timestamp()
         FROM candidate c, updated_invoice i WHERE u.id = c.unmatched_id RETURNING u.*
       )
       SELECT row_to_json(i) AS invoice, row_to_json(u) AS unmatched_payment
       FROM updated_invoice i CROSS JOIN updated_entry u`,
      [id, sellerPublicKey],
    );
    const row = result.rows[0];
    if (!row) return undefined;
    const invoice = this.mapRow(row.invoice);
    invoiceEvents.publish('paid', invoice);
    return { invoice, unmatchedPayment: this.mapUnmatchedPayment(row.unmatched_payment) };
  }

  private mapUnmatchedPayment(row: any): UnmatchedPayment {
    return {
      id: row.id, sellerPublicKey: row.seller_public_key, txHash: row.tx_hash, ledger: Number(row.ledger),
      payerPublicKey: row.payer_public_key, assetCode: row.asset_code, ...(row.asset_issuer ? { assetIssuer: row.asset_issuer } : {}),
      amount: String(row.amount), ...(row.memo ? { memo: row.memo } : {}), ...(row.invoice_id ? { invoiceId: row.invoice_id } : {}),
      reason: row.reason, status: row.status, ...(row.resolution_note ? { resolutionNote: row.resolution_note } : {}),
      ...(row.refund_tx_hash ? { refundTxHash: row.refund_tx_hash } : {}), createdAt: new Date(row.created_at), ...(row.resolved_at ? { resolvedAt: new Date(row.resolved_at) } : {}),
    };
  }

  // Create invoice
  async createInvoice(data: Partial<Invoice>): Promise<Invoice> {
    await this.ensureSchema();
    return this.insertInvoice(this.db, data);
  }

  /**
   * Insert a whole batch in one transaction (#1266): every row lands or
   * the transaction rolls back and none does. Rows return in input order.
   * Created events publish only after COMMIT, never for a rolled-back row.
   */
  async createInvoicesBatch(data: Partial<Invoice>[]): Promise<Invoice[]> {
    await this.ensureSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const created: Invoice[] = [];
      for (const row of data) {
        created.push(await this.insertInvoice(client, row, false));
      }
      await client.query('COMMIT');
      for (const invoice of created) {
        invoiceEvents.publish('created', invoice);
      }
      return created;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async insertInvoice(
    executor: { query: (text: string, values?: any[]) => Promise<any> },
    data: Partial<Invoice>,
    publish = true,
  ): Promise<Invoice> {
    const id = data.id || uuidv4();
    const createdAt = new Date();
    const expiresAt = data.expiresAt || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const originalExpiresAt = data.originalExpiresAt || expiresAt;

    const result = await executor.query(
      `INSERT INTO invoices (
        id, seller_public_key, seller_muxed_address, seller_email, amount, asset_code, asset_issuer,
        memo, description, customer_name, customer_email, 
        status, created_at, expires_at, original_expires_at, expiry_extended, payees,
        sponsorship_enabled, fee_sponsorship_enabled
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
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
        data.payees && data.payees.length > 0 ? JSON.stringify(data.payees) : null,
        data.sponsorshipEnabled === true,
        data.feeSponsorshipEnabled === true,
      ]
    );

    logger.info('Invoice created in Postgres', { invoiceId: id });
    const created = this.mapRow(result.rows[0]);
    if (publish) {
      invoiceEvents.publish('created', created);
    }
    return created;
  }

  async importInvoices(invoices: Invoice[]): Promise<void> {
    if (!invoices.length) return;
    await this.ensureSchema();
    const fields = {
      id: 'id', seller_public_key: 'sellerPublicKey', seller_muxed_address: 'sellerMuxedAddress',
      seller_name: 'sellerName', seller_email: 'sellerEmail', amount: 'amount', asset_code: 'assetCode',
      asset_issuer: 'assetIssuer', memo: 'memo', description: 'description', customer_name: 'customerName',
      customer_email: 'customerEmail', status: 'status', payment_tx_hash: 'paymentTxHash',
      payer_public_key: 'payerPublicKey', ledger: 'ledger', created_at: 'createdAt', paid_at: 'paidAt',
      refund_tx_hash: 'refundTxHash', refunded_at: 'refundedAt', refund_ledger: 'refundLedger',
      expires_at: 'expiresAt', original_expires_at: 'originalExpiresAt', expiry_extended: 'expiryExtended',
      anchoring_tx_hash: 'anchoringTxHash', payments: 'payments', received_amount: 'receivedAmount',
    } as const;
    const columns = [...Object.keys(fields), 'metadata'];
    const rows = invoices.map(invoice => ({
      ...Object.fromEntries(Object.entries(fields).map(([column, field]) => {
        const value = invoice[field];
        // Match pg's Date parameter serialization for the legacy TIMESTAMP columns.
        const localTimestamp = value instanceof Date
          ? new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, -1)
          : value;
        return [column, localTimestamp];
      })),
      metadata: invoice.lineItems ? { lineItems: invoice.lineItems } : null,
    }));
    const names = columns.join(', ');
    await this.db.query(
      `INSERT INTO invoices (${names})
       SELECT ${names} FROM jsonb_populate_recordset(NULL::invoices, $1::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(rows)],
    );
  }

  async appendStatusEvent(
    invoiceId: string, status: StatusEventStatus, txHash?: string, at: Date = new Date(),
  ): Promise<StatusEvent | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
      `INSERT INTO invoice_status_history (invoice_id, status, occurred_at, tx_hash)
       SELECT id, $2, $3, $4 FROM invoices WHERE id = $1
       RETURNING status, occurred_at, tx_hash`,
      [invoiceId, status, at, txHash ?? null],
    );
    const row = result.rows[0];
    return row && { status: row.status, at: new Date(row.occurred_at), ...(row.tx_hash ? { txHash: row.tx_hash } : {}) };
  }

  async getStatusHistory(invoiceId: string): Promise<StatusEvent[]> {
    await this.ensureSchema();
    const result = await this.db.query(
      `SELECT status, occurred_at, tx_hash FROM invoice_status_history
       WHERE invoice_id = $1 ORDER BY occurred_at, event_id`,
      [invoiceId],
    );
    return result.rows.map(row => ({
      status: row.status, at: new Date(row.occurred_at), ...(row.tx_hash ? { txHash: row.tx_hash } : {}),
    }));
  }

  // Get invoice by ID
  async getInvoiceById(id: string): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
      'SELECT * FROM invoices WHERE id = $1',
      [id]
    );

    return result.rows[0] ? this.mapRow(result.rows[0]) : undefined;
  }

  // Get invoice by memo
  async getInvoiceByMemo(memo: string): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
      "SELECT * FROM invoices WHERE memo = $1 ORDER BY (status = 'PENDING') DESC, created_at DESC, id DESC LIMIT 1",
      [memo]
    );

    return result.rows[0] ? this.mapRow(result.rows[0]) : undefined;
  }

  async getInvoiceByTxHash(txHash: string): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
      'SELECT * FROM invoices WHERE payment_tx_hash = $1 OR refund_tx_hash = $1 OR claim_tx_hash = $1',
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

    const extending = updates.expiryExtended === true && updates.expiresAt !== undefined;
    if (extending) {
      fields.push("status = CASE WHEN status = 'EXPIRED' THEN 'PENDING' ELSE status END");
    } else if (updates.status !== undefined) {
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
    if (updates.claimableBalanceId !== undefined) {
      fields.push(`claimable_balance_id = $${paramIndex++}`);
      values.push(updates.claimableBalanceId);
    }
    if (updates.claimTxHash !== undefined) {
      fields.push(`claim_tx_hash = $${paramIndex++}`);
      values.push(updates.claimTxHash);
    }
    if (updates.claimableReclaimAt !== undefined) {
      fields.push(`claimable_reclaim_at = $${paramIndex++}`);
      values.push(updates.claimableReclaimAt);
    }
    if (updates.claimableReclaimedAt !== undefined) {
      fields.push(`claimable_reclaimed_at = $${paramIndex++}`);
      values.push(updates.claimableReclaimedAt);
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
    if (updates.description !== undefined) {
      fields.push(`description = $${paramIndex++}`);
      values.push(updates.description);
    }

    if (fields.length === 0) return invoice;

    values.push(id);
    const eligibility = extending ? " AND status IN ('PENDING', 'EXPIRED') AND NOT expiry_extended" : '';
    const result = await this.db.query(
      `UPDATE invoices SET ${fields.join(', ')} WHERE id = $${paramIndex}${eligibility} RETURNING *`,
      values
    );

    logger.debug('Invoice updated in Postgres', { invoiceId: id });
    if (!result.rows[0]) return undefined;
    const updated = this.mapRow(result.rows[0]);
    invoiceEvents.publishChange(invoice, updated);
    return updated;
  }

  // Mark as paid
  async markAsPaid(
    id: string,
    txHash: string,
    payerPublicKey: string,
    meta?: { ledger?: number; paidAt?: Date }
  ): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const existing = await this.getInvoiceById(id);
    if (!existing || existing.status === 'PAID') return existing;
    if (!Number.isFinite(meta?.ledger)) {
      throw new Error('Ledger sequence is required to mark invoice as paid');
    }
    const result = await this.db.query(
      `UPDATE invoices
       SET status = 'PAID', payment_tx_hash = $2, payer_public_key = $3, paid_at = $4, ledger = $5
       WHERE id = $1 AND status <> 'PAID'
       RETURNING *`,
      [id, txHash, payerPublicKey, meta?.paidAt ?? new Date(), meta?.ledger],
    );
    return result.rows[0] ? this.mapRow(result.rows[0]) : this.getInvoiceById(id);
  }

  async recordClaimable(
    id: string,
    paymentTxHash: string,
    balanceId: string,
    payerPublicKey: string,
    ledger: number,
    reclaimAt: Date,
    createdAt: Date,
  ): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const before = await this.getInvoiceById(id);
    const result = await this.db.query(
      `UPDATE invoices
       SET status = 'CLAIMABLE', payment_tx_hash = $2, payer_public_key = $3,
           ledger = $4, paid_at = $5, claimable_balance_id = $6, claimable_reclaim_at = $7
       WHERE id = $1 AND status = 'PENDING'
       RETURNING *`,
      [id, paymentTxHash, payerPublicKey, ledger, createdAt, balanceId, reclaimAt],
    );
    if (!result.rows[0]) return undefined;
    const updated = this.mapRow(result.rows[0]);
    invoiceEvents.publishChange(before, updated);
    return updated;
  }

  async markClaimed(
    id: string,
    balanceId: string,
    txHash: string,
    ledger: number,
    claimedAt: Date,
  ): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const before = await this.getInvoiceById(id);
    const result = await this.db.query(
      `UPDATE invoices
       SET status = 'PAID', claim_tx_hash = $3, ledger = $4, paid_at = $5
       WHERE id = $1 AND status = 'CLAIMABLE' AND claimable_balance_id = $2
       RETURNING *`,
      [id, balanceId, txHash, ledger, claimedAt],
    );
    if (!result.rows[0]) return undefined;
    const updated = this.mapRow(result.rows[0]);
    invoiceEvents.publishChange(before, updated);
    return updated;
  }

  async markClaimableReclaimed(
    id: string,
    balanceId: string,
    txHash: string,
    reclaimedAt: Date,
  ): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const before = await this.getInvoiceById(id);
    const result = await this.db.query(
      `UPDATE invoices
       SET status = 'EXPIRED', claim_tx_hash = $3, claimable_reclaimed_at = $4
       WHERE id = $1 AND status = 'CLAIMABLE' AND claimable_balance_id = $2
         AND claimable_reclaim_at <= $4
       RETURNING *`,
      [id, balanceId, txHash, reclaimedAt],
    );
    if (!result.rows[0]) return undefined;
    const updated = this.mapRow(result.rows[0]);
    invoiceEvents.publishChange(before, updated);
    return updated;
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
    const result = await this.db.query(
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
    if (!result.rows[0]) return undefined;
    const updated = this.mapRow(result.rows[0]);
    // One UPDATE, so there is no prior row to diff: the flag says what happened.
    invoiceEvents.publish(paid ? 'paid' : 'payment_recorded', updated);
    return updated;
  }

  /**
   * Expire one invoice if it is still pending and past due. The condition is
   * in the UPDATE itself, so a settlement that commits first wins.
   */
  async expireInvoice(id: string): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const result = await pool.query(
      `UPDATE invoices
       SET status = 'EXPIRED'
       WHERE id = $1 AND status = 'PENDING' AND expires_at < NOW()
       RETURNING *`,
      [id],
    );
    if (result.rows[0]) {
      const expired = this.mapRow(result.rows[0]);
      invoiceEvents.publish('expired', expired);
      return expired;
    }
    return this.getInvoiceById(id);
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

    const result = await this.db.query(query, values);
    return result.rows.map(row => this.mapRow(row));
  }

  /** Invoices this account paid, newest payment first, one page of them. */
  async getInvoicesByPayer(
    payerPublicKey: string,
    pagination: { limit: number; offset: number },
  ): Promise<{ invoices: Invoice[]; total: number }> {
    await this.ensureSchema();
    if (!payerPublicKey.trim() || isSimulatedPayer(payerPublicKey)) return { invoices: [], total: 0 };

    const where = 'payer_public_key = $1 OR payments @> $2::jsonb';
    const params = [payerPublicKey, JSON.stringify([{ payerPublicKey }])];
    const [count, page] = await Promise.all([
      this.db.query(`SELECT COUNT(*)::int AS total FROM invoices WHERE ${where}`, params),
      this.db.query(
        `SELECT * FROM invoices WHERE ${where}
         ORDER BY COALESCE(paid_at, created_at) DESC, id DESC
         LIMIT $3 OFFSET $4`,
        [...params, pagination.limit, pagination.offset],
      ),
    ]);
    return {
      invoices: page.rows.map((row) => this.mapRow(row)),
      total: count.rows[0]?.total ?? 0,
    };
  }

  // Get stats
  async getStats(sellerPublicKey: string): Promise<any> {
    await this.ensureSchema();
    const result = await this.db.query(
      `SELECT 
        COUNT(*) as total_invoices,
        COUNT(*) FILTER (WHERE status = 'PAID') as paid_invoices,
        COUNT(*) FILTER (WHERE status = 'PENDING' AND (expires_at IS NULL OR expires_at > NOW())) as pending_invoices,
        COUNT(*) FILTER (WHERE status = 'EXPIRED' OR (status = 'PENDING' AND expires_at IS NOT NULL AND expires_at <= NOW())) as expired_invoices,
        COUNT(*) FILTER (WHERE status = 'UNCOLLECTIBLE') as uncollectible_invoices,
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
      uncollectible_invoices: parseInt(row.uncollectible_invoices, 10),
      total_revenue: parseFloat(row.total_revenue),
      asset_code: row.asset_code,
    };
  }

  // Mark expired invoices
  async markExpiredInvoices(expiredBefore = new Date()): Promise<number> {
    await this.ensureSchema();
    const result = await this.db.query(
      `UPDATE invoices 
       SET status = 'EXPIRED' 
       WHERE status = 'PENDING' AND expires_at < $1
       RETURNING *`,
      [expiredBefore],
    );

    for (const row of result.rows) {
      invoiceEvents.publish('expired', this.mapRow(row));
    }

    const count = result.rowCount || 0;
    if (count > 0) {
      logger.info('Marked invoices as expired in Postgres', { count });
    }

    return count;
  }

  // Map database row to Invoice interface
  private mapRow(row: any): Invoice {
    return {
      id: row.id,
      sellerPublicKey: row.seller_public_key,
      sellerMuxedAddress: row.seller_muxed_address || undefined,
      sellerName: row.seller_name || undefined,
      sellerEmail: row.seller_email || undefined,
      lineItems: Array.isArray(row.metadata?.lineItems) ? row.metadata.lineItems : undefined,
      amount: parseFloat(row.amount),
      assetCode: row.asset_code,
      assetIssuer: row.asset_issuer || undefined,
      memo: row.memo,
      description: row.description || undefined,
      customerName: row.customer_name || undefined,
      customerEmail: row.customer_email || undefined,
      status: row.status,
      paymentTxHash: row.payment_tx_hash || undefined,
      claimableBalanceId: row.claimable_balance_id || undefined,
      claimTxHash: row.claim_tx_hash || undefined,
      claimableReclaimAt: row.claimable_reclaim_at ? new Date(row.claimable_reclaim_at) : undefined,
      claimableReclaimedAt: row.claimable_reclaimed_at ? new Date(row.claimable_reclaimed_at) : undefined,
      anchoringTxHash: row.anchoring_tx_hash || undefined,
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
      ...(row.sponsorship_enabled ? { sponsorshipEnabled: true } : {}),
      payments: Array.isArray(row.payments)
        ? row.payments.map((payment: any) => ({ ...payment, paidAt: new Date(payment.paidAt) }))
        : [],
      receivedAmount: String(row.received_amount ?? '0'),
      ...(row.fee_sponsorship_enabled ? { feeSponsorshipEnabled: true } : {}),
      ...(Array.isArray(row.payees) && row.payees.length > 0 ? { payees: row.payees } : {}),
    };
  }
}

export default new PostgresStorage();
