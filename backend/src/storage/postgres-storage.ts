// Postgres storage - Database-backed persistence
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../config/database';
import { normalizeAssetCode } from '../utils/asset-helpers';
import { normalizeStroops } from '../utils/amount-compare';
import logger from '../utils/log';
import invoiceEvents from '../events/invoice-event-bus';

import type { Invoice, StatusEvent, StatusEventStatus } from './memory-storage';

/** Last migration this build expects to be applied. */
export const EXPECTED_SCHEMA_VERSION = '0005_invoice_timestamps_utc';

/**
 * Verify the database has been migrated by the versioned runner. Throws an
 * actionable error so the operator knows to run `npm run db:migrate` instead of
 * letting the store fail later with a missing column.
 */
export async function assertSchemaVersion(
  db: Pick<typeof pool, 'query'> = pool,
  expected: string = EXPECTED_SCHEMA_VERSION,
): Promise<void> {
  const hint =
    `Database schema is not migrated to ${expected}. ` +
    'Run `npm run db:migrate` from backend/ first.';
  try {
    const table = await db.query('SELECT TO_REGCLASS($1) AS table_name', ['schema_migrations']);
    if (!table.rows[0]?.table_name) throw new Error(hint);
    const applied = await db.query('SELECT version FROM schema_migrations');
    const versions = new Set<string>(applied.rows.map((row: any) => String(row.version)));
    if (!versions.has(expected)) throw new Error(hint);
  } catch (error) {
    if (error instanceof Error && error.message.includes('Database schema is not migrated')) throw error;
    throw new Error(hint);
  }
}

/** Parse a value that Postgres returns from a NUMERIC(20,0) stroop column. */
function dbStroops(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (value === null || value === undefined) return 0n;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  const text = String(value).trim();
  if (text === '') return 0n;
  if (/^-?\d+$/.test(text)) return BigInt(text);
  return normalizeStroops(text);
}

function serializeStroops(value: unknown): string {
  return dbStroops(value).toString();
}

/** Send timestamptz values as UTC instants independent of the process time zone. */
function dateParam(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export class PostgresStorage {
  constructor(private readonly db: Pick<typeof pool, 'query'> = pool) {}

  // Create invoice
  async createInvoice(data: Partial<Invoice>): Promise<Invoice> {
    const id = data.id || uuidv4();
    const createdAt = data.createdAt ? new Date(data.createdAt) : new Date();
    const expiresAt = data.expiresAt ? new Date(data.expiresAt) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const originalExpiresAt = data.originalExpiresAt ? new Date(data.originalExpiresAt) : expiresAt;
    const lineItems = data.lineItems?.map((line) => ({
      label: line.label,
      quantity: Number(line.quantity),
      unitPrice: serializeStroops(line.unitPrice),
    }));

    const result = await this.db.query(
      `INSERT INTO invoices (
        id, seller_public_key, seller_muxed_address, seller_name, seller_email, amount, asset_code, asset_issuer,
        memo, description, customer_name, customer_email,
        status, created_at, expires_at, original_expires_at, expiry_extended, payees,
        sponsorship_enabled, fee_sponsorship_enabled, metadata
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
      RETURNING *`,
      [
        id,
        data.sellerPublicKey,
        data.sellerMuxedAddress || null,
        data.sellerName || null,
        data.sellerEmail || null,
        serializeStroops(data.amount),
        normalizeAssetCode(data.assetCode),
        data.assetIssuer || null,
        data.memo,
        data.description || null,
        data.customerName || null,
        data.customerEmail || null,
        'PENDING',
        dateParam(createdAt),
        dateParam(expiresAt),
        dateParam(originalExpiresAt),
        data.expiryExtended ?? false,
        data.payees && data.payees.length > 0 ? JSON.stringify(data.payees) : null,
        data.sponsorshipEnabled === true,
        data.feeSponsorshipEnabled === true,
        lineItems && lineItems.length > 0 ? JSON.stringify({ lineItems }) : null,
      ]
    );

    logger.info('Invoice created in Postgres', { invoiceId: id });
    const created = this.mapRow(result.rows[0]);
    invoiceEvents.publish('created', created);
    return created;
  }

  async importInvoices(invoices: Invoice[]): Promise<void> {
    if (!invoices.length) return;
    const fields = {
      id: 'id', seller_public_key: 'sellerPublicKey', seller_muxed_address: 'sellerMuxedAddress',
      seller_name: 'sellerName', seller_email: 'sellerEmail', amount: 'amount', asset_code: 'assetCode',
      asset_issuer: 'assetIssuer', memo: 'memo', description: 'description', customer_name: 'customerName',
      customer_email: 'customerEmail', status: 'status', payment_tx_hash: 'paymentTxHash',
      payer_public_key: 'payerPublicKey', ledger: 'ledger', created_at: 'createdAt', paid_at: 'paidAt',
      refund_tx_hash: 'refundTxHash', refunded_at: 'refundedAt', refund_ledger: 'refundLedger',
      expires_at: 'expiresAt', original_expires_at: 'originalExpiresAt', expiry_extended: 'expiryExtended',
      anchoring_tx_hash: 'anchoringTxHash', payments: 'payments', received_amount: 'receivedAmount',
      sponsorship_enabled: 'sponsorshipEnabled', fee_sponsorship_enabled: 'feeSponsorshipEnabled',
    } as const;
    const columns = [...Object.keys(fields), 'payees', 'metadata'];
    const rows = invoices.map(invoice => {
      const paymentsJson = (invoice.payments ?? []).map((payment) => ({
        ...payment,
        amount: serializeStroops(payment.amount),
        paidAt: payment.paidAt instanceof Date ? payment.paidAt.toISOString() : payment.paidAt,
      }));
      const lineItems = invoice.lineItems?.map((line) => ({
        label: line.label,
        quantity: Number(line.quantity),
        unitPrice: serializeStroops(line.unitPrice),
      }));
      const values = Object.fromEntries(Object.entries(fields).map(([column, field]) => {
        const value = (invoice as any)[field];
        if (column === 'amount' || column === 'received_amount') return [column, serializeStroops(value)];
        if (column === 'payments') return [column, paymentsJson];
        if (column === 'sponsorship_enabled' || column === 'fee_sponsorship_enabled' || column === 'expiry_extended') {
          return [column, Boolean(value)];
        }
        if (value instanceof Date) return [column, value.toISOString()];
        return [column, value];
      }));
      return {
        ...values,
        payees: invoice.payees && invoice.payees.length > 0 ? invoice.payees : null,
        metadata: lineItems && lineItems.length > 0 ? { lineItems } : null,
      };
    });
    const names = columns.join(', ');
    await this.db.query(
      `INSERT INTO invoices (${names})
       SELECT ${names} FROM jsonb_populate_recordset(NULL::invoices, $1::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(rows)],
    );

    const paymentRows = invoices.flatMap((invoice) => {
      const payments = [...(invoice.payments ?? [])];
      if (
        invoice.paymentTxHash &&
        !payments.some((payment) => payment.txHash === invoice.paymentTxHash)
      ) {
        payments.push({
          txHash: invoice.paymentTxHash,
          amount: invoice.amount,
          payerPublicKey: invoice.payerPublicKey ?? '',
          ledger: invoice.ledger ?? 0,
          paidAt: invoice.paidAt ?? invoice.createdAt,
        });
      }
      return payments.map((payment) => ({
        tx_hash: payment.txHash,
        invoice_id: invoice.id,
        amount: serializeStroops(payment.amount),
        payer_public_key: payment.payerPublicKey || null,
        ledger: payment.ledger ?? null,
        paid_at: payment.paidAt instanceof Date ? payment.paidAt.toISOString() : payment.paidAt,
      }));
    });
    if (paymentRows.length > 0) {
      await this.db.query(
        `INSERT INTO invoice_payments (tx_hash, invoice_id, amount, payer_public_key, ledger, paid_at)
         SELECT tx_hash, invoice_id, amount, payer_public_key, ledger, paid_at
         FROM jsonb_populate_recordset(NULL::invoice_payments, $1::jsonb)
         ON CONFLICT (tx_hash) DO NOTHING`,
        [JSON.stringify(paymentRows)],
      );
    }
  }

  async appendStatusEvent(
    invoiceId: string, status: StatusEventStatus, txHash?: string, at: Date = new Date(), detail?: string,
  ): Promise<StatusEvent | undefined> {
    const invoice = await this.getInvoiceById(invoiceId);
    if (!invoice) return undefined;
    // Equivalent of the memory store's 100 ms duplicate-event collapse.
    const existing = await this.db.query(
      `SELECT status, occurred_at, tx_hash, detail FROM invoice_status_events
       WHERE invoice_id = $1 AND status = $2
         AND COALESCE(tx_hash, '') = COALESCE($3, '')
         AND COALESCE(detail, '') = COALESCE($4, '')
         AND ABS(EXTRACT(EPOCH FROM (occurred_at - $5::timestamptz)) * 1000) < 100
       ORDER BY event_id DESC LIMIT 1`,
      [invoiceId, status, txHash ?? null, detail ?? null, at],
    );
    if (existing.rows[0]) return this.statusEventFromRow(existing.rows[0]);

    const result = await this.db.query(
      `INSERT INTO invoice_status_events (invoice_id, status, occurred_at, tx_hash, detail)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING status, occurred_at, tx_hash, detail`,
      [invoiceId, status, dateParam(at), txHash ?? null, detail ?? null],
    );
    return result.rows[0] ? this.statusEventFromRow(result.rows[0]) : undefined;
  }

  async getStatusHistory(invoiceId: string): Promise<StatusEvent[]> {
    const result = await this.db.query(
      `SELECT status, occurred_at, tx_hash, detail FROM invoice_status_events
       WHERE invoice_id = $1 ORDER BY occurred_at, event_id`,
      [invoiceId],
    );
    return result.rows.map(row => this.statusEventFromRow(row));
  }

  private statusEventFromRow(row: any): StatusEvent {
    return {
      status: row.status,
      at: new Date(row.occurred_at),
      ...(row.tx_hash ? { txHash: row.tx_hash } : {}),
      ...(row.detail ? { detail: row.detail } : {}),
    };
  }

  // Get invoice by ID
  async getInvoiceById(id: string): Promise<Invoice | undefined> {
    const result = await this.db.query('SELECT * FROM invoices WHERE id = $1', [id]);
    return result.rows[0] ? this.mapRow(result.rows[0]) : undefined;
  }

  // Get invoice by memo
  async getInvoiceByMemo(memo: string): Promise<Invoice | undefined> {
    const result = await this.db.query(
      "SELECT * FROM invoices WHERE memo = $1 ORDER BY (status = 'PENDING') DESC, created_at DESC, id DESC LIMIT 1",
      [memo]
    );
    return result.rows[0] ? this.mapRow(result.rows[0]) : undefined;
  }

  async getInvoiceByTxHash(txHash: string): Promise<Invoice | undefined> {
    const result = await this.db.query(
      `SELECT * FROM invoices
       WHERE payment_tx_hash = $1
          OR refund_tx_hash = $1
          OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(COALESCE(payments, '[]'::jsonb)) p
            WHERE p->>'txHash' = $1
          )
          OR EXISTS (SELECT 1 FROM invoice_payments WHERE tx_hash = $1)
       LIMIT 1`,
      [txHash]
    );
    return result.rows[0] ? this.mapRow(result.rows[0]) : undefined;
  }

  // Update invoice
  async updateInvoice(id: string, updates: Partial<Invoice>): Promise<Invoice | undefined> {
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
      values.push(dateParam(updates.paidAt));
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
      values.push(dateParam(updates.refundedAt));
    }
    if (updates.refundLedger !== undefined) {
      fields.push(`refund_ledger = $${paramIndex++}`);
      values.push(updates.refundLedger);
    }
    if (updates.expiresAt !== undefined) {
      fields.push(`expires_at = $${paramIndex++}`);
      values.push(dateParam(updates.expiresAt));
    }
    if (updates.originalExpiresAt !== undefined) {
      fields.push(`original_expires_at = $${paramIndex++}`);
      values.push(dateParam(updates.originalExpiresAt));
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
    if (updates.sellerName !== undefined) {
      fields.push(`seller_name = $${paramIndex++}`);
      values.push(updates.sellerName);
    }
    if (updates.lineItems !== undefined) {
      const lineItems = updates.lineItems.map((line) => ({
        label: line.label,
        quantity: Number(line.quantity),
        unitPrice: serializeStroops(line.unitPrice),
      }));
      if (lineItems.length > 0) {
        fields.push(`metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{lineItems}', $${paramIndex++}::jsonb)`);
        values.push(JSON.stringify(lineItems));
      } else {
        fields.push("metadata = CASE WHEN metadata IS NULL THEN NULL ELSE metadata - 'lineItems' END");
      }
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
    const existing = await this.getInvoiceById(id);
    if (!existing) return undefined;
    if (existing.status === 'PAID' || existing.status === 'REFUNDED') return existing;
    if (!Number.isFinite(meta?.ledger)) {
      throw new Error('Ledger sequence is required to mark invoice as paid');
    }
    const result = await this.db.query(
      `UPDATE invoices
       SET status = 'PAID', payment_tx_hash = $2, payer_public_key = $3, paid_at = $4, ledger = $5
       WHERE id = $1 AND status NOT IN ('PAID', 'REFUNDED')
       RETURNING *`,
      [id, txHash, payerPublicKey, dateParam(meta?.paidAt ?? new Date()), meta?.ledger],
    );
    if (!result.rows[0]) return this.getInvoiceById(id);
    const updated = this.mapRow(result.rows[0]);
    invoiceEvents.publishChange(existing, updated);
    return updated;
  }

  async markAsRefunded(
    id: string,
    refundTxHash: string,
    meta?: { ledger?: number; refundedAt?: Date }
  ): Promise<Invoice | undefined> {
    const existing = await this.getInvoiceById(id);
    if (!existing) return undefined;
    if (existing.status === 'REFUNDED') return existing;
    const result = await this.db.query(
      `UPDATE invoices
       SET status = 'REFUNDED', refund_tx_hash = $2, refunded_at = $3, refund_ledger = $4
       WHERE id = $1 AND status <> 'REFUNDED'
       RETURNING *`,
      [id, refundTxHash, dateParam(meta?.refundedAt ?? new Date()), meta?.ledger ?? null],
    );
    if (result.rows[0]) {
      const updated = this.mapRow(result.rows[0]);
      invoiceEvents.publishChange(existing, updated);
      return updated;
    }
    return this.getInvoiceById(id);
  }

  async recordPayment(
    id: string,
    payment: Invoice['payments'][number],
    receivedAmount: bigint | string | number,
    paid: boolean,
  ): Promise<Invoice | undefined> {
    const existing = await this.getInvoiceById(id);
    if (!existing) return undefined;
    if (existing.status === 'PAID' || existing.status === 'REFUNDED') return existing;
    const paymentAmount = serializeStroops(payment.amount);
    const paidAt = payment.paidAt instanceof Date ? payment.paidAt : new Date(payment.paidAt);
    const jsonPayment = JSON.stringify([{
      txHash: payment.txHash,
      amount: paymentAmount,
      payerPublicKey: payment.payerPublicKey,
      ledger: payment.ledger,
      paidAt: paidAt.toISOString(),
    }]);
    const result = await this.db.query(
      `WITH updated AS (
         UPDATE invoices
         SET payments = COALESCE(payments, '[]'::jsonb) || $3::jsonb,
             received_amount = $4,
             status = CASE WHEN $5 THEN 'PAID' ELSE status END,
             payment_tx_hash = CASE WHEN $5 THEN $6 ELSE payment_tx_hash END,
             payer_public_key = CASE WHEN $5 THEN $7 ELSE payer_public_key END,
             ledger = CASE WHEN $5 THEN $8 ELSE ledger END,
             paid_at = CASE WHEN $5 THEN $12 ELSE paid_at END
         WHERE id = $1 AND status NOT IN ('PAID', 'REFUNDED')
         RETURNING *
       ), inserted_payment AS (
         INSERT INTO invoice_payments (tx_hash, invoice_id, amount, payer_public_key, ledger, paid_at)
         SELECT $9, $1, $2, $10, $11, $12 FROM updated
         ON CONFLICT (tx_hash) DO NOTHING
       )
       SELECT * FROM updated`,
      [
        id,
        paymentAmount,
        jsonPayment,
        serializeStroops(receivedAmount),
        paid,
        payment.txHash,
        payment.payerPublicKey,
        payment.ledger,
        payment.txHash,
        payment.payerPublicKey,
        payment.ledger,
        paidAt.toISOString(),
      ],
    );
    if (!result.rows[0]) return this.getInvoiceById(id);
    const updated = this.mapRow(result.rows[0]);
    invoiceEvents.publish(paid ? 'paid' : 'payment_recorded', updated);
    return updated;
  }

  /**
   * Expire one invoice if it is still pending and past due. The condition is
   * in the UPDATE itself, so a settlement that commits first wins.
   */
  async expireInvoice(id: string): Promise<Invoice | undefined> {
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

  async getPendingInvoices(): Promise<Invoice[]> {
    const result = await this.db.query("SELECT * FROM invoices WHERE status = 'PENDING' ORDER BY created_at DESC");
    return result.rows.map(row => this.mapRow(row));
  }

  // Get all invoices
  async getAllInvoices(filter?: { status?: string }): Promise<Invoice[]> {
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
      total_revenue: Number(dbStroops(row.total_revenue)) / 10_000_000,
      asset_code: row.asset_code,
    };
  }

  // Mark expired invoices
  async markExpiredInvoices(): Promise<number> {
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
    const lineItems = Array.isArray(row.metadata?.lineItems)
      ? row.metadata.lineItems.map((line: any) => ({
          label: String(line.label),
          quantity: Number(line.quantity),
          unitPrice: dbStroops(line.unitPrice),
        }))
      : undefined;
    const payments = Array.isArray(row.payments)
      ? row.payments.map((payment: any) => ({
          txHash: String(payment.txHash),
          amount: dbStroops(payment.amount),
          payerPublicKey: String(payment.payerPublicKey),
          ledger: Number(payment.ledger),
          paidAt: new Date(payment.paidAt),
        }))
      : [];
    return {
      id: row.id,
      sellerPublicKey: row.seller_public_key,
      sellerMuxedAddress: row.seller_muxed_address || undefined,
      sellerName: row.seller_name || undefined,
      sellerEmail: row.seller_email || undefined,
      lineItems: lineItems && lineItems.length > 0 ? lineItems : undefined,
      amount: dbStroops(row.amount),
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
      expiresAt: new Date(row.expires_at),
      originalExpiresAt: row.original_expires_at ? new Date(row.original_expires_at) : new Date(row.expires_at),
      expiryExtended: Boolean(row.expiry_extended),
      ...(row.sponsorship_enabled ? { sponsorshipEnabled: true } : {}),
      payments,
      receivedAmount: dbStroops(row.received_amount ?? '0'),
      ...(row.fee_sponsorship_enabled ? { feeSponsorshipEnabled: true } : {}),
      ...(Array.isArray(row.payees) && row.payees.length > 0 ? { payees: row.payees } : {}),
    };
  }
}

export default new PostgresStorage();
