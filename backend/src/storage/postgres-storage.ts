// Postgres storage - Database-backed persistence
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../config/database';
import { normalizeAssetCode } from '../utils/asset-helpers';
import { isDecimalEqual } from '../utils/amount-compare';
import { isSimulatedPayer } from '../utils/payer-lookup';
import logger from '../utils/log';
import invoiceEvents from '../events/invoice-event-bus';
import type {
  WebhookAttemptLog,
  WebhookDestination,
  WebhookOutboxInsert,
  WebhookOutboxRow,
} from '../services/webhook-types';

import type {
  AnchorMismatchFinding,
  Invoice,
  InvoiceRefund,
  StatusEvent,
  StatusEventStatus,
  UnmatchedPayment,
} from './memory-storage';

export class PostgresStorage {
  constructor(private readonly db: Pick<typeof pool, 'query' | 'connect'> = pool) {}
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
              AND pg_get_constraintdef(oid) NOT LIKE '%PARTIALLY_REFUNDED%'
          ) THEN
            ALTER TABLE invoices DROP CONSTRAINT invoices_status_check;
            ALTER TABLE invoices ADD CONSTRAINT invoices_status_check
              CHECK (status IN ('PENDING', 'ESCROWED', 'PAID', 'CLAIMABLE', 'PARTIALLY_REFUNDED', 'REFUNDED', 'EXPIRED', 'CANCELLED', 'UNCOLLECTIBLE'));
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
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_balance_id TEXT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claim_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_reclaim_at TIMESTAMPTZ;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_reclaimed_at TIMESTAMPTZ;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchoring_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchor_ledger_key TEXT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchor_live_until_ledger BIGINT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchor_expires_at TIMESTAMP;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS batch_anchor JSONB;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS settlement VARCHAR(16) NOT NULL DEFAULT 'classic';
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS escrow_contract_id TEXT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS token_contract_address TEXT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS escrow_invoice_key VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS hold_secs BIGINT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS release_after BIGINT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS escrow_create_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS funding_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS release_tx_hash VARCHAR(64);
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
        CREATE TABLE IF NOT EXISTS event_cursors (
          contract_id TEXT PRIMARY KEY,
          last_ledger BIGINT NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS anchor_mismatch_findings (
          id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          invoice_id TEXT NOT NULL,
          seller_public_key TEXT NOT NULL,
          claimed_digest VARCHAR(64) NOT NULL,
          expected_digest VARCHAR(64),
          tx_hash VARCHAR(64) NOT NULL,
          ledger BIGINT NOT NULL,
          contract_id TEXT NOT NULL,
          detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (contract_id, tx_hash, invoice_id, claimed_digest)
        );
        CREATE INDEX IF NOT EXISTS idx_anchor_mismatch_findings_invoice
          ON anchor_mismatch_findings(invoice_id, detected_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_claim_tx_hash ON invoices(claim_tx_hash) WHERE claim_tx_hash IS NOT NULL;
        CREATE TABLE IF NOT EXISTS webhook_outbox (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          event_id UUID NOT NULL,
          type VARCHAR(64) NOT NULL,
          payload TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          seller_public_key VARCHAR(69) NOT NULL,
          invoice_id TEXT,
          destination_id UUID,
          status VARCHAR(20) NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          lease_owner TEXT,
          lease_expires_at TIMESTAMPTZ,
          last_error TEXT,
          delivered_at TIMESTAMPTZ,
          dead_lettered_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS idx_webhook_outbox_due ON webhook_outbox(status, next_attempt_at);
        CREATE INDEX IF NOT EXISTS idx_webhook_outbox_seller ON webhook_outbox(seller_public_key, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_webhook_outbox_invoice_order ON webhook_outbox(invoice_id, destination_id, created_at);
        CREATE TABLE IF NOT EXISTS webhook_attempts (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          delivery_id UUID NOT NULL REFERENCES webhook_outbox(id) ON DELETE CASCADE,
          attempt_number INTEGER NOT NULL,
          attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          outcome VARCHAR(20) NOT NULL,
          status_code INTEGER,
          error TEXT,
          duration_ms INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_webhook_attempts_delivery ON webhook_attempts(delivery_id, attempt_number);
        CREATE TABLE IF NOT EXISTS webhook_destinations (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          seller_public_key VARCHAR(69) NOT NULL,
          url TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          enabled BOOLEAN NOT NULL DEFAULT true,
          event_types JSONB NOT NULL DEFAULT '[]'::jsonb,
          secret TEXT NOT NULL,
          previous_secret TEXT,
          previous_secret_expires_at TIMESTAMPTZ,
          pinned_ip VARCHAR(64),
          auto_disabled_at TIMESTAMPTZ,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_webhook_destinations_seller ON webhook_destinations(seller_public_key);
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
        settlement, escrow_contract_id, token_contract_address, escrow_invoice_key,
        hold_secs, escrow_create_tx_hash, sponsorship_enabled, fee_sponsorship_enabled
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
        $17, $18, $19, $20, $21, $22, $23, $24, $25)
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
        data.settlement ?? 'classic',
        data.escrowContractId || null,
        data.tokenContractAddress || null,
        data.escrowInvoiceKey || null,
        data.holdSecs ?? null,
        data.escrowCreateTxHash || null,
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
      claimable_balance_id: 'claimableBalanceId', claim_tx_hash: 'claimTxHash',
      claimable_reclaim_at: 'claimableReclaimAt', claimable_reclaimed_at: 'claimableReclaimedAt',
      expires_at: 'expiresAt', original_expires_at: 'originalExpiresAt', expiry_extended: 'expiryExtended',
      anchoring_tx_hash: 'anchoringTxHash', batch_anchor: 'batchAnchor',
      payments: 'payments', received_amount: 'receivedAmount',
      settlement: 'settlement', escrow_contract_id: 'escrowContractId', token_contract_address: 'tokenContractAddress',
      escrow_invoice_key: 'escrowInvoiceKey', hold_secs: 'holdSecs', release_after: 'releaseAfter',
      escrow_create_tx_hash: 'escrowCreateTxHash', funding_tx_hash: 'fundingTxHash', release_tx_hash: 'releaseTxHash',
    } as const;
    // TIMESTAMPTZ columns take the instant itself; the legacy TIMESTAMP
    // columns need the local wall-clock form below.
    const instantColumns = new Set(['claimable_reclaim_at', 'claimable_reclaimed_at']);
    const columns = [...Object.keys(fields), 'refunds', 'refunded_amount', 'metadata'];
    const rows = invoices.map(invoice => ({
      ...Object.fromEntries(Object.entries(fields).map(([column, field]) => {
        if (column === 'batch_anchor') return [column, invoice.batchAnchor ?? null];
        const value = invoice[field];
        if (instantColumns.has(column)) return [column, value instanceof Date ? value.toISOString() : value];
        if (column === 'settlement' && (value === undefined || value === null)) {
          return [column, 'classic'];
        }
        // Match pg's Date parameter serialization for the legacy TIMESTAMP columns.
        const localTimestamp = value instanceof Date
          ? new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, -1)
          : value;
        return [column, localTimestamp];
      })),
      refunds: invoice.refunds ?? [],
      refunded_amount: invoice.refundedAmount ?? '0',
      metadata: invoice.lineItems ? { lineItems: invoice.lineItems } : null,
    }));
    const names = columns.join(', ');
    // One transaction: the invoices and the refund rows that back their
    // per-payment refund limits are restored together or not at all.
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO invoices (${names})
         SELECT ${names} FROM jsonb_populate_recordset(NULL::invoices, $1::jsonb)
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [JSON.stringify(rows)],
      );
      const insertedIds = new Set(inserted.rows.map(row => row.id));
      const refunds = invoices
        .filter(invoice => insertedIds.has(invoice.id))
        .flatMap(invoice => (invoice.refunds ?? []).map(refund => ({
          tx_hash: refund.txHash,
          invoice_id: invoice.id,
          payment_tx_hash: refund.paymentTxHash,
          amount: refund.amount,
          ledger: refund.ledger,
          refunded_at: refund.refundedAt instanceof Date ? refund.refundedAt.toISOString() : refund.refundedAt,
        })));
      if (refunds.length) {
        await client.query(
          `INSERT INTO invoice_refunds (tx_hash, invoice_id, payment_tx_hash, amount, ledger, refunded_at)
           SELECT tx_hash, invoice_id, payment_tx_hash, amount, ledger, refunded_at
           FROM jsonb_to_recordset($1::jsonb) AS refund(
             tx_hash VARCHAR(64), invoice_id UUID, payment_tx_hash VARCHAR(64),
             amount NUMERIC, ledger BIGINT, refunded_at TIMESTAMPTZ
           )`,
          [JSON.stringify(refunds)],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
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
    // Like the memory store's hash index: the settling, refund and claim
    // hashes, every partial payment in `payments`, and every partial refund.
    const result = await this.db.query(
      `SELECT * FROM invoices
       WHERE payment_tx_hash = $1 OR refund_tx_hash = $1 OR claim_tx_hash = $1
          OR payments @> $2::jsonb
          OR id IN (SELECT invoice_id FROM invoice_refunds WHERE tx_hash = $1)
       ORDER BY created_at, id
       LIMIT 1`,
      [txHash, JSON.stringify([{ txHash }])]
    );

    return result.rows[0] ? this.mapRow(result.rows[0]) : undefined;
  }

  // Update invoice
  async updateInvoice(id: string, updates: Partial<Invoice>, client?: any): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const invoice = await this.getInvoiceById(id);
    if (!invoice) return undefined;
    const db = client ?? pool;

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
    const escrowFields: Array<[keyof Invoice, string]> = [
      ['settlement', 'settlement'],
      ['escrowContractId', 'escrow_contract_id'],
      ['tokenContractAddress', 'token_contract_address'],
      ['escrowInvoiceKey', 'escrow_invoice_key'],
      ['holdSecs', 'hold_secs'],
      ['releaseAfter', 'release_after'],
      ['escrowCreateTxHash', 'escrow_create_tx_hash'],
      ['fundingTxHash', 'funding_tx_hash'],
      ['releaseTxHash', 'release_tx_hash'],
    ];
    for (const [key, column] of escrowFields) {
      if ((updates as any)[key] !== undefined) {
        fields.push(`${column} = $${paramIndex++}`);
        values.push((updates as any)[key]);
      }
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
    if (updates.batchAnchor !== undefined) {
      fields.push(`batch_anchor = $${paramIndex++}`);
      values.push(updates.batchAnchor ? JSON.stringify(updates.batchAnchor) : null);
    }
    if (updates.anchorLedgerKey !== undefined) {
      fields.push(`anchor_ledger_key = $${paramIndex++}`);
      values.push(updates.anchorLedgerKey);
    }
    if (updates.anchorLiveUntilLedger !== undefined) {
      fields.push(`anchor_live_until_ledger = $${paramIndex++}`);
      values.push(updates.anchorLiveUntilLedger);
    }
    if (updates.anchorExpiresAt !== undefined) {
      fields.push(`anchor_expires_at = $${paramIndex++}`);
      values.push(updates.anchorExpiresAt);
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

  // Mark as paid; optional outbox rows are inserted in the same transaction.
  async markAsPaid(
    id: string,
    txHash: string,
    payerPublicKey: string,
    meta?: { ledger?: number; paidAt?: Date },
    outboxEvents?: WebhookOutboxInsert[],
  ): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const existing = await this.getInvoiceById(id);
    if (!existing || existing.status === 'PAID') return existing;
    if (!Number.isFinite(meta?.ledger)) {
      throw new Error('Ledger sequence is required to mark invoice as paid');
    }
    const client = await this.db.connect();
    let updated: Invoice | undefined;
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE invoices
         SET status = 'PAID', payment_tx_hash = $2, payer_public_key = $3,
             paid_at = $4, ledger = $5
         WHERE id = $1 AND status <> 'PAID'
         RETURNING *`,
        [id, txHash, payerPublicKey, meta?.paidAt ?? new Date(), meta?.ledger],
      );
      if (!result.rows[0]) {
        await client.query('ROLLBACK');
        return this.getInvoiceById(id);
      }
      if (outboxEvents?.length) {
        await this.insertOutboxRowsWithClient(client, outboxEvents);
      }
      await client.query('COMMIT');
      updated = this.mapRow(result.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    if (updated) invoiceEvents.publishChange(existing, updated);
    return updated;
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
    meta?: { ledger?: number; refundedAt?: Date },
    outboxEvents?: WebhookOutboxInsert[],
  ): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const existing = await this.getInvoiceById(id);
    if (!existing || (existing.status !== 'PAID' && !(existing.settlement === 'escrow' && existing.status === 'ESCROWED'))) return undefined;
    const client = await this.db.connect();
    let updated: Invoice | undefined;
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE invoices
         SET status = 'REFUNDED', refund_tx_hash = $2, refunded_at = $3, refund_ledger = $4
         WHERE id = $1 AND (status = 'PAID' OR (status = 'ESCROWED' AND settlement = 'escrow'))
         RETURNING *`,
        [id, refundTxHash, meta?.refundedAt ?? new Date(), meta?.ledger ?? null],
      );
      if (!result.rows[0]) {
        await client.query('ROLLBACK');
        return undefined;
      }
      if (outboxEvents?.length) {
        await this.insertOutboxRowsWithClient(client, outboxEvents);
      }
      await client.query('COMMIT');
      updated = this.mapRow(result.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    if (updated) invoiceEvents.publishChange(existing, updated);
    return updated;
  }

  async recordRefund(id: string, refund: InvoiceRefund): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
      `WITH current_invoice AS MATERIALIZED (
         SELECT i.*,
           COALESCE(
             (SELECT payment->>'amount'
              FROM jsonb_array_elements(COALESCE(i.payments, '[]'::jsonb)) payment
              WHERE payment->>'txHash' = $3::text
              LIMIT 1),
             CASE WHEN i.payment_tx_hash = $3::text THEN i.amount::text END
           ) AS selected_payment_amount,
           COALESCE((
             SELECT SUM(r.amount)
             FROM invoice_refunds r
             WHERE r.invoice_id = i.id AND r.payment_tx_hash = $3::text
           ), 0) AS payment_refunded_amount
         FROM invoices i
         WHERE i.id = $1 AND i.status IN ('PAID', 'PARTIALLY_REFUNDED')
         FOR UPDATE
       ),
       inserted AS (
         INSERT INTO invoice_refunds (tx_hash, invoice_id, payment_tx_hash, amount, ledger, refunded_at)
         SELECT $2::text, id, $3::text, $4::numeric, $5::bigint, $6::timestamptz
         FROM current_invoice
         WHERE selected_payment_amount IS NOT NULL
           AND $4::numeric > 0
           AND payment_refunded_amount + $4::numeric <= selected_payment_amount::numeric
           AND COALESCE(refunded_amount, 0) + $4::numeric <= amount
           AND NOT EXISTS (SELECT 1 FROM invoices WHERE payment_tx_hash = $2::text)
         ON CONFLICT (tx_hash) DO NOTHING
         RETURNING invoice_id, tx_hash
       )
       UPDATE invoices i
       SET refunds = COALESCE(i.refunds, '[]'::jsonb) || jsonb_build_array($7::jsonb),
           refunded_amount = COALESCE(i.refunded_amount, 0) + $4::numeric,
           refund_tx_hash = $2::text,
           refund_ledger = $5::bigint,
           refunded_at = $6::timestamptz,
           status = CASE WHEN COALESCE(i.refunded_amount, 0) + $4::numeric = i.amount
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
    if (result.rows[0]) {
      const updated = this.mapRow(result.rows[0]);
      invoiceEvents.publishChange({ ...updated, status: 'PAID' }, updated);
      return updated;
    }
    // A repeat of the same refund hash is idempotent; a different payload or
    // an over-refund is not recorded.
    const existing = await this.db.query(
      `SELECT i.*, r.payment_tx_hash AS refund_payment_tx_hash, r.amount AS refund_amount
       FROM invoice_refunds r
       JOIN invoices i ON i.id = r.invoice_id
       WHERE r.tx_hash = $1 AND r.invoice_id = $2`,
      [refund.txHash, id],
    );
    const row = existing.rows[0];
    if (
      row &&
      row.refund_payment_tx_hash === refund.paymentTxHash &&
      row.refund_amount !== undefined &&
      isDecimalEqual(String(row.refund_amount), String(refund.amount))
    ) {
      return this.mapRow(row);
    }
    return undefined;
  }

  async recordPayment(
    id: string,
    payment: Invoice['payments'][number],
    receivedAmount: string,
    paid: boolean,
    outboxEvents?: WebhookOutboxInsert[],
  ): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const client = await this.db.connect();
    let updated: Invoice | undefined;
    try {
      await client.query('BEGIN');
      const result = await client.query(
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
      if (!result.rows[0]) {
        await client.query('ROLLBACK');
        return undefined;
      }
      if (outboxEvents?.length) {
        await this.insertOutboxRowsWithClient(client, outboxEvents);
      }
      await client.query('COMMIT');
      updated = this.mapRow(result.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    if (updated) invoiceEvents.publish(paid ? 'paid' : 'payment_recorded', updated);
    return updated;
  }

  // ── Webhook outbox and destinations ───────────────────────────────

  private mapOutboxRow(row: any): WebhookOutboxRow {
    return {
      id: row.id,
      eventId: row.event_id,
      type: row.type,
      payload: row.payload,
      version: Number(row.version ?? 1),
      sellerPublicKey: row.seller_public_key,
      invoiceId: row.invoice_id || undefined,
      destinationId: row.destination_id || null,
      status: row.status,
      attempts: Number(row.attempts ?? 0),
      createdAt: new Date(row.created_at),
      nextAttemptAt: new Date(row.next_attempt_at),
      leaseOwner: row.lease_owner || undefined,
      leaseExpiresAt: row.lease_expires_at ? new Date(row.lease_expires_at) : undefined,
      lastError: row.last_error || undefined,
      deliveredAt: row.delivered_at ? new Date(row.delivered_at) : undefined,
      deadLetteredAt: row.dead_lettered_at ? new Date(row.dead_lettered_at) : undefined,
    };
  }

  private mapDestinationRow(row: any): WebhookDestination {
    return {
      id: row.id,
      sellerPublicKey: row.seller_public_key,
      url: row.url,
      description: row.description ?? '',
      enabled: Boolean(row.enabled),
      eventTypes: Array.isArray(row.event_types) ? row.event_types : [],
      secret: row.secret,
      previousSecret: row.previous_secret || undefined,
      previousSecretExpiresAt: row.previous_secret_expires_at
        ? new Date(row.previous_secret_expires_at)
        : undefined,
      pinnedIp: row.pinned_ip || undefined,
      autoDisabledAt: row.auto_disabled_at ? new Date(row.auto_disabled_at) : undefined,
      consecutiveFailures: Number(row.consecutive_failures ?? 0),
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    };
  }

  private async insertOutboxRowsWithClient(
    client: any,
    rows: WebhookOutboxInsert[],
  ): Promise<WebhookOutboxRow[]> {
    const inserted: WebhookOutboxRow[] = [];
    for (const row of rows) {
      const createdAt = row.createdAt ?? new Date();
      const result = await client.query(
        `INSERT INTO webhook_outbox
          (id, event_id, type, payload, version, seller_public_key, invoice_id,
           destination_id, status, attempts, created_at, next_attempt_at,
           lease_owner, lease_expires_at, last_error, delivered_at, dead_lettered_at)
         VALUES (COALESCE($1::uuid, gen_random_uuid()), $2::uuid, $3, $4, $5, $6, $7,
                 $8::uuid, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         RETURNING *`,
        [
          row.id ?? null,
          row.eventId,
          row.type,
          row.payload,
          row.version ?? 1,
          row.sellerPublicKey,
          row.invoiceId ?? null,
          row.destinationId ?? null,
          row.status ?? 'pending',
          row.attempts ?? 0,
          createdAt,
          row.nextAttemptAt ?? createdAt,
          row.leaseOwner ?? null,
          row.leaseExpiresAt ?? null,
          row.lastError ?? null,
          row.deliveredAt ?? null,
          row.deadLetteredAt ?? null,
        ],
      );
      inserted.push(this.mapOutboxRow(result.rows[0]));
    }
    return inserted;
  }

  async enqueueWebhookDeliveries(rows: WebhookOutboxInsert[]): Promise<WebhookOutboxRow[]> {
    await this.ensureSchema();
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const inserted = await this.insertOutboxRowsWithClient(client, rows);
      await client.query('COMMIT');
      return inserted;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async listWebhookDeliveries(
    sellerPublicKey: string,
    filter: { status?: string; invoiceId?: string; destinationId?: string; limit?: number } = {},
  ): Promise<WebhookOutboxRow[]> {
    await this.ensureSchema();
    const clauses = ['seller_public_key = $1'];
    const values: any[] = [sellerPublicKey];
    if (filter.status) {
      values.push(filter.status);
      clauses.push(`status = $${values.length}`);
    }
    if (filter.invoiceId) {
      values.push(filter.invoiceId);
      clauses.push(`invoice_id = $${values.length}`);
    }
    if (filter.destinationId) {
      values.push(filter.destinationId);
      clauses.push(`destination_id = $${values.length}::uuid`);
    }
    let query = `SELECT * FROM webhook_outbox WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC`;
    if (filter.limit && filter.limit > 0) {
      values.push(filter.limit);
      query += ` LIMIT $${values.length}`;
    }
    const result = await this.db.query(query, values);
    return result.rows.map((row) => this.mapOutboxRow(row));
  }

  async getWebhookDeliveryById(id: string): Promise<WebhookOutboxRow | undefined> {
    await this.ensureSchema();
    const result = await this.db.query('SELECT * FROM webhook_outbox WHERE id = $1', [id]);
    return result.rows[0] ? this.mapOutboxRow(result.rows[0]) : undefined;
  }

  async claimDueWebhookDeliveries(
    owner: string,
    limit: number,
    leaseMs: number,
  ): Promise<WebhookOutboxRow[]> {
    await this.ensureSchema();
    const result = await this.db.query(
      `WITH candidates AS (
         SELECT o.id
         FROM webhook_outbox o
         WHERE (
           (o.status = 'pending' AND o.next_attempt_at <= NOW())
           OR (o.status = 'leased' AND o.lease_expires_at IS NOT NULL AND o.lease_expires_at <= NOW())
         )
         AND NOT EXISTS (
           SELECT 1 FROM webhook_outbox earlier
           WHERE earlier.status IN ('pending', 'leased')
             AND earlier.id <> o.id
             AND o.invoice_id IS NOT NULL
             AND earlier.invoice_id = o.invoice_id
             AND COALESCE(earlier.destination_id::text, '') = COALESCE(o.destination_id::text, '')
             AND (earlier.created_at < o.created_at
                  OR (earlier.created_at = o.created_at AND earlier.id < o.id))
         )
         ORDER BY o.created_at ASC, o.id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE webhook_outbox o
       SET status = 'leased',
           lease_owner = $1,
           lease_expires_at = NOW() + ($3 * INTERVAL '1 millisecond'),
           attempts = o.attempts + 1
       FROM candidates c
       WHERE o.id = c.id
       RETURNING o.*`,
      [owner, limit, leaseMs],
    );
    return result.rows.map((row) => this.mapOutboxRow(row));
  }

  async completeWebhookDelivery(
    id: string,
    owner: string,
    result: {
      status: 'pending' | 'delivered' | 'dead_letter';
      nextAttemptAt?: Date;
      lastError?: string;
      deliveredAt?: Date;
      deadLetteredAt?: Date;
    },
  ): Promise<WebhookOutboxRow | undefined> {
    await this.ensureSchema();
    const updated = await this.db.query(
      `UPDATE webhook_outbox
       SET status = $3,
           next_attempt_at = COALESCE($4, next_attempt_at),
           last_error = $5,
           delivered_at = COALESCE($6, delivered_at),
           dead_lettered_at = COALESCE($7, dead_lettered_at),
           lease_owner = NULL,
           lease_expires_at = NULL
       WHERE id = $1 AND (lease_owner IS NULL OR lease_owner = $2)
       RETURNING *`,
      [
        id,
        owner,
        result.status,
        result.nextAttemptAt ?? null,
        result.lastError ?? null,
        result.deliveredAt ?? null,
        result.deadLetteredAt ?? null,
      ],
    );
    return updated.rows[0] ? this.mapOutboxRow(updated.rows[0]) : undefined;
  }

  async recordWebhookAttempt(log: WebhookAttemptLog): Promise<WebhookAttemptLog> {
    await this.ensureSchema();
    const result = await this.db.query(
      `INSERT INTO webhook_attempts
        (id, delivery_id, attempt_number, attempted_at, outcome, status_code, error, duration_ms)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2::uuid, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        log.id ?? null,
        log.deliveryId,
        log.attemptNumber,
        log.attemptedAt,
        log.outcome,
        log.statusCode ?? null,
        log.error ?? null,
        log.durationMs ?? null,
      ],
    );
    const row = result.rows[0];
    return {
      id: row.id,
      deliveryId: row.delivery_id,
      attemptNumber: Number(row.attempt_number),
      attemptedAt: new Date(row.attempted_at),
      outcome: row.outcome,
      statusCode: row.status_code ?? undefined,
      error: row.error || undefined,
      durationMs: row.duration_ms ?? undefined,
    };
  }

  async listWebhookAttempts(deliveryId: string): Promise<WebhookAttemptLog[]> {
    await this.ensureSchema();
    const result = await this.db.query(
      'SELECT * FROM webhook_attempts WHERE delivery_id = $1 ORDER BY attempt_number ASC',
      [deliveryId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      deliveryId: row.delivery_id,
      attemptNumber: Number(row.attempt_number),
      attemptedAt: new Date(row.attempted_at),
      outcome: row.outcome,
      statusCode: row.status_code ?? undefined,
      error: row.error || undefined,
      durationMs: row.duration_ms ?? undefined,
    }));
  }

  async replayWebhookDelivery(
    id: string,
    sellerPublicKey: string,
  ): Promise<WebhookOutboxRow | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
      `UPDATE webhook_outbox
       SET status = 'pending', attempts = 0, next_attempt_at = NOW(),
           lease_owner = NULL, lease_expires_at = NULL, last_error = NULL,
           delivered_at = NULL, dead_lettered_at = NULL
       WHERE id = $1 AND seller_public_key = $2 AND status IN ('dead_letter', 'delivered')
       RETURNING *`,
      [id, sellerPublicKey],
    );
    return result.rows[0] ? this.mapOutboxRow(result.rows[0]) : undefined;
  }

  async createWebhookDestination(destination: WebhookDestination): Promise<WebhookDestination> {
    await this.ensureSchema();
    const result = await this.db.query(
      `INSERT INTO webhook_destinations
        (id, seller_public_key, url, description, enabled, event_types, secret,
         previous_secret, previous_secret_expires_at, pinned_ip, auto_disabled_at,
         consecutive_failures, created_at, updated_at)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6::jsonb, $7,
               $8, $9, $10, $11, $12, $13, $14)
       RETURNING *`,
      [
        destination.id ?? null,
        destination.sellerPublicKey,
        destination.url,
        destination.description,
        destination.enabled,
        JSON.stringify(destination.eventTypes),
        destination.secret,
        destination.previousSecret ?? null,
        destination.previousSecretExpiresAt ?? null,
        destination.pinnedIp ?? null,
        destination.autoDisabledAt ?? null,
        destination.consecutiveFailures ?? 0,
        destination.createdAt ?? new Date(),
        destination.updatedAt ?? new Date(),
      ],
    );
    return this.mapDestinationRow(result.rows[0]);
  }

  async getWebhookDestinationById(id: string): Promise<WebhookDestination | undefined> {
    await this.ensureSchema();
    const result = await this.db.query('SELECT * FROM webhook_destinations WHERE id = $1', [id]);
    return result.rows[0] ? this.mapDestinationRow(result.rows[0]) : undefined;
  }

  async listWebhookDestinations(sellerPublicKey: string): Promise<WebhookDestination[]> {
    await this.ensureSchema();
    const result = await this.db.query(
      'SELECT * FROM webhook_destinations WHERE seller_public_key = $1 ORDER BY created_at ASC',
      [sellerPublicKey],
    );
    return result.rows.map((row) => this.mapDestinationRow(row));
  }

  async updateWebhookDestination(
    id: string,
    sellerPublicKey: string,
    updates: Partial<WebhookDestination>,
  ): Promise<WebhookDestination | undefined> {
    await this.ensureSchema();
    const existing = await this.getWebhookDestinationById(id);
    if (!existing || existing.sellerPublicKey !== sellerPublicKey) return undefined;
    const merged: WebhookDestination = {
      ...existing,
      ...updates,
      id: existing.id,
      sellerPublicKey: existing.sellerPublicKey,
      updatedAt: new Date(),
    };
    const result = await this.db.query(
      `UPDATE webhook_destinations
       SET url = $2, description = $3, enabled = $4, event_types = $5::jsonb,
           secret = $6, previous_secret = $7, previous_secret_expires_at = $8,
           pinned_ip = $9, auto_disabled_at = $10, consecutive_failures = $11,
           updated_at = $12
       WHERE id = $1 AND seller_public_key = $13
       RETURNING *`,
      [
        id,
        merged.url,
        merged.description,
        merged.enabled,
        JSON.stringify(merged.eventTypes),
        merged.secret,
        merged.previousSecret ?? null,
        merged.previousSecretExpiresAt ?? null,
        merged.pinnedIp ?? null,
        merged.autoDisabledAt ?? null,
        merged.consecutiveFailures ?? 0,
        merged.updatedAt,
        sellerPublicKey,
      ],
    );
    return result.rows[0] ? this.mapDestinationRow(result.rows[0]) : undefined;
  }

  async deleteWebhookDestination(id: string, sellerPublicKey: string): Promise<boolean> {
    await this.ensureSchema();
    const result = await this.db.query(
      'DELETE FROM webhook_destinations WHERE id = $1 AND seller_public_key = $2',
      [id, sellerPublicKey],
    );
    return (result.rowCount || 0) > 0;
  }

  /**
   * Expire one invoice only if it remains pending and is past due.
   */
  async expireInvoice(id: string): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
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

  async getEventCursor(contractId: string): Promise<number | undefined> {
    await this.ensureSchema();
    const result = await this.db.query(
      'SELECT last_ledger FROM event_cursors WHERE contract_id = $1',
      [contractId],
    );
    return result.rows[0] ? Number(result.rows[0].last_ledger) : undefined;
  }

  async setEventCursor(contractId: string, lastLedger: number): Promise<number> {
    await this.ensureSchema();
    const result = await this.db.query(
      `INSERT INTO event_cursors (contract_id, last_ledger, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (contract_id) DO UPDATE
       SET last_ledger = GREATEST(event_cursors.last_ledger, EXCLUDED.last_ledger),
           updated_at = NOW()
       RETURNING last_ledger`,
      [contractId, lastLedger],
    );
    return Number(result.rows[0].last_ledger);
  }

  async recordAnchorMismatch(finding: AnchorMismatchFinding): Promise<void> {
    await this.ensureSchema();
    await this.db.query(
      `INSERT INTO anchor_mismatch_findings (
        invoice_id, seller_public_key, claimed_digest, expected_digest,
        tx_hash, ledger, contract_id, detected_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (contract_id, tx_hash, invoice_id, claimed_digest) DO NOTHING`,
      [
        finding.invoiceId,
        finding.sellerPublicKey,
        finding.claimedDigest,
        finding.expectedDigest ?? null,
        finding.txHash,
        finding.ledger,
        finding.contractId,
        finding.detectedAt,
      ],
    );
  }

  async getAnchorMismatchFindings(filter?: { invoiceId?: string }): Promise<AnchorMismatchFinding[]> {
    await this.ensureSchema();
    const result = filter?.invoiceId
      ? await this.db.query(
          `SELECT invoice_id, seller_public_key, claimed_digest, expected_digest,
                  tx_hash, ledger, contract_id, detected_at
           FROM anchor_mismatch_findings WHERE invoice_id = $1
           ORDER BY detected_at, id`,
          [filter.invoiceId],
        )
      : await this.db.query(
          `SELECT invoice_id, seller_public_key, claimed_digest, expected_digest,
                  tx_hash, ledger, contract_id, detected_at
           FROM anchor_mismatch_findings ORDER BY detected_at, id`,
        );
    return result.rows.map((row) => ({
      invoiceId: row.invoice_id,
      sellerPublicKey: row.seller_public_key,
      claimedDigest: row.claimed_digest,
      expectedDigest: row.expected_digest ?? undefined,
      txHash: row.tx_hash,
      ledger: Number(row.ledger),
      contractId: row.contract_id,
      detectedAt: new Date(row.detected_at),
    }));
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
      ...(row.settlement === 'escrow' ? { settlement: 'escrow' as const } : {}),
      ...(row.escrow_contract_id ? { escrowContractId: row.escrow_contract_id } : {}),
      ...(row.token_contract_address ? { tokenContractAddress: row.token_contract_address } : {}),
      ...(row.escrow_invoice_key ? { escrowInvoiceKey: row.escrow_invoice_key } : {}),
      ...(row.hold_secs !== null && row.hold_secs !== undefined ? { holdSecs: Number(row.hold_secs) } : {}),
      ...(row.release_after !== null && row.release_after !== undefined ? { releaseAfter: Number(row.release_after) } : {}),
      ...(row.escrow_create_tx_hash ? { escrowCreateTxHash: row.escrow_create_tx_hash } : {}),
      ...(row.funding_tx_hash ? { fundingTxHash: row.funding_tx_hash } : {}),
      ...(row.release_tx_hash ? { releaseTxHash: row.release_tx_hash } : {}),
      paymentTxHash: row.payment_tx_hash || undefined,
      claimableBalanceId: row.claimable_balance_id || undefined,
      claimTxHash: row.claim_tx_hash || undefined,
      claimableReclaimAt: row.claimable_reclaim_at ? new Date(row.claimable_reclaim_at) : undefined,
      claimableReclaimedAt: row.claimable_reclaimed_at ? new Date(row.claimable_reclaimed_at) : undefined,
      anchoringTxHash: row.anchoring_tx_hash || undefined,
      anchorLedgerKey: row.anchor_ledger_key || undefined,
      anchorLiveUntilLedger:
        row.anchor_live_until_ledger === null || row.anchor_live_until_ledger === undefined
          ? undefined
          : Number(row.anchor_live_until_ledger),
      anchorExpiresAt: row.anchor_expires_at ? new Date(row.anchor_expires_at) : undefined,
      batchAnchor: row.batch_anchor ?? undefined,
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
      refundedAmount: String(row.refunded_amount ?? '0'),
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
