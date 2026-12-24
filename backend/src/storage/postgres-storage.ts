// Postgres storage - Database-backed persistence
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../config/database';
import { normalizeAssetCode } from '../utils/asset-helpers';
import logger from '../utils/log';
import invoiceEvents from '../events/invoice-event-bus';

import type { Invoice, InvoiceRefund, StatusEvent, StatusEventStatus } from './memory-storage';

export class PostgresStorage {
  constructor(private readonly db: Pick<typeof pool, 'query'> = pool) {}
  private schemaReady: Promise<void> | null = null;

  private ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.db.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conrelid = 'invoices'::regclass AND conname = 'invoices_status_check'
              AND pg_get_constraintdef(oid) NOT LIKE '%CLAIMABLE%'
          ) THEN
            ALTER TABLE invoices DROP CONSTRAINT invoices_status_check;
            ALTER TABLE invoices ADD CONSTRAINT invoices_status_check
              CHECK (status IN ('PENDING', 'PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'CLAIMABLE', 'EXPIRED', 'CANCELLED', 'UNCOLLECTIBLE'));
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
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunds JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunded_amount NUMERIC NOT NULL DEFAULT 0;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchoring_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS received_amount NUMERIC NOT NULL DEFAULT 0;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS fee_sponsorship_enabled BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_balance_id TEXT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claim_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_reclaim_at TIMESTAMPTZ;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_reclaimed_at TIMESTAMPTZ;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payees JSONB;
        CREATE TABLE IF NOT EXISTS invoice_status_history (
          event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
          status TEXT NOT NULL,
          occurred_at TIMESTAMPTZ NOT NULL,
          tx_hash TEXT,
          detail TEXT
        );
        ALTER TABLE invoice_status_history ADD COLUMN IF NOT EXISTS detail TEXT;
        CREATE TABLE IF NOT EXISTS invoice_refunds (
          tx_hash VARCHAR(64) PRIMARY KEY,
          invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
          payment_tx_hash VARCHAR(64) NOT NULL,
          amount NUMERIC NOT NULL CHECK (amount > 0),
          ledger BIGINT NOT NULL,
          refunded_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_invoice_refunds_invoice
          ON invoice_refunds(invoice_id, payment_tx_hash);
        CREATE INDEX IF NOT EXISTS idx_invoice_status_history_invoice
          ON invoice_status_history(invoice_id, occurred_at, event_id);
        CREATE OR REPLACE FUNCTION record_invoice_status() RETURNS TRIGGER AS $$
        BEGIN
          IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
            INSERT INTO invoice_status_history (invoice_id, status, occurred_at, tx_hash, detail)
            VALUES (
              NEW.id,
              CASE NEW.status WHEN 'PENDING' THEN 'CREATED' WHEN 'CANCELLED' THEN 'VOIDED' ELSE NEW.status END,
              clock_timestamp(),
              CASE WHEN NEW.status = 'PAID' THEN COALESCE(NEW.claim_tx_hash, NEW.payment_tx_hash)
                   WHEN NEW.status = 'CLAIMABLE' THEN NEW.payment_tx_hash
                   WHEN NEW.status = 'EXPIRED' THEN NEW.claim_tx_hash
                   WHEN NEW.status IN ('REFUNDED', 'PARTIALLY_REFUNDED') THEN NEW.refund_tx_hash END
              , CASE WHEN NEW.claimable_reclaimed_at IS NOT NULL THEN 'Payer reclaimed the claimable balance' END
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
        CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_claim_tx_hash ON invoices(claim_tx_hash) WHERE claim_tx_hash IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_refund_tx_hash ON invoices(refund_tx_hash) WHERE refund_tx_hash IS NOT NULL;
      `).then(() => undefined).catch((error) => {
        // Do not cache a failed setup: the next call tries again.
        this.schemaReady = null;
        throw error;
      });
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

    const result = await this.db.query(
      `INSERT INTO invoices (
        id, seller_public_key, seller_muxed_address, seller_email, amount, asset_code, asset_issuer,
        memo, description, customer_name, customer_email, 
        status, created_at, expires_at, original_expires_at, expiry_extended, fee_sponsorship_enabled, payees
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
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
        data.feeSponsorshipEnabled ?? false,
        data.payees && data.payees.length > 0 ? JSON.stringify(data.payees) : null,
      ]
    );

    logger.info('Invoice created in Postgres', { invoiceId: id });
    const created = this.mapRow(result.rows[0]);
    invoiceEvents.publish('created', created);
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
      refunds: 'refunds', refunded_amount: 'refundedAmount',
      fee_sponsorship_enabled: 'feeSponsorshipEnabled',
      claimable_balance_id: 'claimableBalanceId', claim_tx_hash: 'claimTxHash',
      claimable_reclaim_at: 'claimableReclaimAt', claimable_reclaimed_at: 'claimableReclaimedAt',
    } as const;
    const columns = [...Object.keys(fields), 'metadata'];
    const rows = invoices.map(invoice => ({
      ...Object.fromEntries(Object.entries(fields).map(([column, field]) => {
        const value = invoice[field];
        // Match pg's Date parameter serialization for the legacy TIMESTAMP columns.
        const localTimestamp = value instanceof Date
          ? new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, -1)
          : value;
        if (column === 'payments') return [column, value ?? []];
        if (column === 'received_amount' || column === 'refunded_amount') return [column, value ?? '0'];
        if (column === 'refunds') return [column, value ?? []];
        return [column, column === 'fee_sponsorship_enabled' ? value ?? false : localTimestamp];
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
    await this.db.query(`
      INSERT INTO invoice_refunds (tx_hash, invoice_id, payment_tx_hash, amount, ledger, refunded_at)
      SELECT refund->>'txHash', id, refund->>'paymentTxHash', (refund->>'amount')::numeric,
             (refund->>'ledger')::bigint, (refund->>'refundedAt')::timestamptz
      FROM invoices i, jsonb_array_elements(COALESCE(i.refunds, '[]'::jsonb)) refund
      ON CONFLICT (tx_hash) DO NOTHING
    `);
  }

  async appendStatusEvent(
    invoiceId: string, status: StatusEventStatus, txHash?: string, at: Date = new Date(), detail?: string,
  ): Promise<StatusEvent | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
      `INSERT INTO invoice_status_history (invoice_id, status, occurred_at, tx_hash, detail)
       SELECT id, $2, $3, $4, $5 FROM invoices WHERE id = $1
       RETURNING status, occurred_at, tx_hash, detail`,
      [invoiceId, status, at, txHash ?? null, detail ?? null],
    );
    const row = result.rows[0];
    return row && {
      status: row.status,
      at: new Date(row.occurred_at),
      ...(row.tx_hash ? { txHash: row.tx_hash } : {}),
      ...(row.detail ? { detail: row.detail } : {}),
    };
  }

  async getStatusHistory(invoiceId: string): Promise<StatusEvent[]> {
    await this.ensureSchema();
    const result = await this.db.query(
      `SELECT status, occurred_at, tx_hash, detail FROM invoice_status_history
       WHERE invoice_id = $1 ORDER BY occurred_at, event_id`,
      [invoiceId],
    );
    return result.rows.map(row => ({
      status: row.status, at: new Date(row.occurred_at), ...(row.tx_hash ? { txHash: row.tx_hash } : {}),
      ...(row.detail ? { detail: row.detail } : {}),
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
      `SELECT * FROM invoices i
       WHERE payment_tx_hash = $1 OR refund_tx_hash = $1 OR claim_tx_hash = $1
          OR EXISTS (SELECT 1 FROM invoice_refunds r WHERE r.invoice_id = i.id AND r.tx_hash = $1)
          OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(COALESCE(i.refunds, '[]'::jsonb)) refund
            WHERE refund->>'txHash' = $1
          )
       LIMIT 1`,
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
    if (updates.refunds !== undefined) {
      fields.push(`refunds = $${paramIndex++}::jsonb`);
      values.push(JSON.stringify(updates.refunds));
    }
    if (updates.refundedAmount !== undefined) {
      fields.push(`refunded_amount = $${paramIndex++}`);
      values.push(updates.refundedAmount);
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
    txHash: string,
    balanceId: string,
    payerPublicKey: string,
    ledger: number,
    reclaimAt: Date,
    createdAt: Date,
  ): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const previous = await this.getInvoiceById(id);
    const result = await this.db.query(
      `UPDATE invoices
       SET status = 'CLAIMABLE', payment_tx_hash = $2, payer_public_key = $3,
           ledger = $4, paid_at = $5, claimable_balance_id = $6, claimable_reclaim_at = $7
       WHERE id = $1 AND status = 'PENDING'
       RETURNING *`,
      [id, txHash, payerPublicKey, ledger, createdAt, balanceId, reclaimAt],
    );
    if (!result.rows[0]) return undefined;
    const updated = this.mapRow(result.rows[0]);
    invoiceEvents.publishChange(previous, updated);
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
    const previous = await this.getInvoiceById(id);
    const result = await this.db.query(
      `UPDATE invoices
       SET status = 'PAID', claim_tx_hash = $3, ledger = $4, paid_at = $5
       WHERE id = $1 AND status = 'CLAIMABLE' AND claimable_balance_id = $2
       RETURNING *`,
      [id, balanceId, txHash, ledger, claimedAt],
    );
    if (!result.rows[0]) return undefined;
    const updated = this.mapRow(result.rows[0]);
    invoiceEvents.publish('paid', updated);
    return updated;
  }

  async markClaimableReclaimed(
    id: string,
    balanceId: string,
    txHash: string,
    reclaimedAt: Date,
  ): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const previous = await this.getInvoiceById(id);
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
    invoiceEvents.publishChange(previous, updated);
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

  async recordRefund(id: string, refund: InvoiceRefund): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
      `WITH current_invoice AS MATERIALIZED (
         SELECT i.*,
           COALESCE(
             (SELECT payment->>'amount'
              FROM jsonb_array_elements(COALESCE(i.payments, '[]'::jsonb)) payment
              WHERE payment->>'txHash' = $3
              LIMIT 1),
             CASE WHEN i.payment_tx_hash = $3 THEN i.amount::text END
           ) AS selected_payment_amount,
           COALESCE((
             SELECT SUM(r.amount)
             FROM invoice_refunds r
             WHERE r.invoice_id = i.id AND r.payment_tx_hash = $3
           ), 0) AS payment_refunded_amount
         FROM invoices i
         WHERE i.id = $1 AND i.status IN ('PAID', 'PARTIALLY_REFUNDED')
         FOR UPDATE
       ),
       inserted AS (
         INSERT INTO invoice_refunds (tx_hash, invoice_id, payment_tx_hash, amount, ledger, refunded_at)
         SELECT $2, id, $3, $4::numeric, $5, $6
         FROM current_invoice
         WHERE selected_payment_amount IS NOT NULL
           AND $4::numeric > 0
           AND payment_refunded_amount + $4::numeric <= selected_payment_amount::numeric
           AND refunded_amount + $4::numeric <= amount
         ON CONFLICT (tx_hash) DO NOTHING
         RETURNING invoice_id, tx_hash
       )
       UPDATE invoices i
       SET refunds = COALESCE(i.refunds, '[]'::jsonb) || jsonb_build_array($7::jsonb),
           refunded_amount = i.refunded_amount + $4::numeric,
           refund_tx_hash = $2,
           refund_ledger = $5,
           refunded_at = $6,
           status = CASE WHEN i.refunded_amount + $4::numeric = i.amount
                         THEN 'REFUNDED' ELSE 'PARTIALLY_REFUNDED' END
       FROM inserted
       WHERE i.id = inserted.invoice_id
       RETURNING i.*`,
      [
        id,
        refund.txHash,
        refund.paymentTxHash,
        refund.amount,
        refund.ledger,
        refund.refundedAt,
        JSON.stringify(refund),
      ],
    );
    if (!result.rows[0]) {
      const owner = await this.getInvoiceByTxHash(refund.txHash);
      const existing = owner?.id === id
        ? (owner.refunds ?? []).find((item) => item.txHash === refund.txHash)
        : undefined;
      return existing &&
        existing.paymentTxHash === refund.paymentTxHash &&
        existing.amount === refund.amount
        ? owner
        : undefined;
    }
    const updated = this.mapRow(result.rows[0]);
    invoiceEvents.publish('refunded', updated);
    return updated;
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
  async markExpiredInvoices(): Promise<number> {
    await this.ensureSchema();
    const result = await this.db.query(
      `UPDATE invoices 
       SET status = 'EXPIRED' 
       WHERE status = 'PENDING' AND expires_at < NOW()
       RETURNING *`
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
    const normalizeDecimal = (value: unknown): string => {
      const amount = String(value ?? '0');
      return amount.includes('.') ? amount.replace(/0+$/, '').replace(/\.$/, '') : amount;
    };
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
      anchoringTxHash: row.anchoring_tx_hash || undefined,
      payerPublicKey: row.payer_public_key || undefined,
      ledger: row.ledger === null || row.ledger === undefined ? undefined : Number(row.ledger),
      createdAt: new Date(row.created_at),
      paidAt: row.paid_at ? new Date(row.paid_at) : undefined,
      refundTxHash: row.refund_tx_hash || undefined,
      refundedAt: row.refunded_at ? new Date(row.refunded_at) : undefined,
      refundLedger: row.refund_ledger === null || row.refund_ledger === undefined ? undefined : Number(row.refund_ledger),
      refunds: Array.isArray(row.refunds)
        ? row.refunds.map((refund: any) => ({ ...refund, refundedAt: new Date(refund.refundedAt) }))
        : [],
      refundedAmount: normalizeDecimal(row.refunded_amount),
      expiresAt: new Date(row.expires_at),
      originalExpiresAt: row.original_expires_at ? new Date(row.original_expires_at) : new Date(row.expires_at),
      expiryExtended: Boolean(row.expiry_extended),
      feeSponsorshipEnabled: Boolean(row.fee_sponsorship_enabled),
      claimableBalanceId: row.claimable_balance_id || undefined,
      claimTxHash: row.claim_tx_hash || undefined,
      claimableReclaimAt: row.claimable_reclaim_at ? new Date(row.claimable_reclaim_at) : undefined,
      claimableReclaimedAt: row.claimable_reclaimed_at ? new Date(row.claimable_reclaimed_at) : undefined,
      payments: Array.isArray(row.payments)
        ? row.payments.map((payment: any) => ({ ...payment, paidAt: new Date(payment.paidAt) }))
        : [],
      receivedAmount: String(row.received_amount ?? '0'),
      ...(Array.isArray(row.payees) && row.payees.length > 0 ? { payees: row.payees } : {}),
    };
  }
}

export default new PostgresStorage();
