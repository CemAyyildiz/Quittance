// Postgres storage - Database-backed persistence
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../config/database';
import { normalizeAssetCode } from '../utils/asset-helpers';
import { amountToStroops, stroopsToDecimal } from '../utils/amount-compare';
import type {
  CreateInvoiceStorageInput,
  Invoice,
  InvoiceLineItemRecord,
  InvoicePaymentRecord,
} from './memory-storage';

function parseStoredStroops(
  stroopsColumn: unknown,
  decimalFallback: unknown,
): bigint {
  if (stroopsColumn !== null && stroopsColumn !== undefined && String(stroopsColumn).trim() !== '') {
    return BigInt(String(stroopsColumn).trim());
  }
  if (decimalFallback !== null && decimalFallback !== undefined && String(decimalFallback).trim() !== '') {
    return amountToStroops(String(decimalFallback));
  }
  return 0n;
}

function serializePaymentForJsonb(payment: InvoicePaymentRecord) {
  return {
    txHash: payment.txHash,
    amount: stroopsToDecimal(payment.amount),
    amountStroops: payment.amount.toString(),
    payerPublicKey: payment.payerPublicKey,
    ledger: payment.ledger,
    paidAt: payment.paidAt instanceof Date ? payment.paidAt.toISOString() : String(payment.paidAt),
  };
}

function serializeLineItemsForJsonb(lineItems?: InvoiceLineItemRecord[]) {
  if (!lineItems) return null;
  return JSON.stringify(
    lineItems.map((item) => ({
      label: item.label,
      quantity: item.quantity,
      unitPrice: stroopsToDecimal(item.unitPrice),
      unitPriceStroops: item.unitPrice.toString(),
    })),
  );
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
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS line_items JSONB;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS received_amount NUMERIC NOT NULL DEFAULT 0;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS amount_stroops BIGINT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS received_amount_stroops BIGINT NOT NULL DEFAULT 0;
        UPDATE invoices
        SET amount_stroops = TRUNC(amount * 10000000)::BIGINT
        WHERE amount_stroops IS NULL AND amount IS NOT NULL;
        UPDATE invoices
        SET received_amount_stroops = TRUNC(received_amount * 10000000)::BIGINT
        WHERE received_amount_stroops = 0 AND received_amount IS NOT NULL AND received_amount <> 0;
        CREATE INDEX IF NOT EXISTS idx_invoices_payment_tx_hash ON invoices(payment_tx_hash);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_refund_tx_hash ON invoices(refund_tx_hash) WHERE refund_tx_hash IS NOT NULL;
      `).then(() => undefined);
    }
    return this.schemaReady;
  }

  // Create invoice
  async createInvoice(data: CreateInvoiceStorageInput): Promise<Invoice> {
    await this.ensureSchema();
    const id = data.id || uuidv4();
    const createdAt = new Date();
    const expiresAt = data.expiresAt || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const originalExpiresAt = data.originalExpiresAt || expiresAt;
    const amountStroops = amountToStroops(data.amount!);
    const normalizedLineItems: InvoiceLineItemRecord[] | undefined = data.lineItems?.map((item) => ({
      label: item.label,
      quantity: item.quantity,
      unitPrice: amountToStroops(item.unitPrice),
    }));

    const result = await pool.query(
      `INSERT INTO invoices (
        id, seller_public_key, seller_muxed_address, seller_email, amount, amount_stroops,
        line_items, asset_code, asset_issuer,
        memo, description, customer_name, customer_email, 
        status, created_at, expires_at, original_expires_at, expiry_extended
      ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
      RETURNING *`,
      [
        id,
        data.sellerPublicKey,
        data.sellerMuxedAddress || null,
        data.sellerEmail || null,
        stroopsToDecimal(amountStroops),
        amountStroops.toString(),
        serializeLineItemsForJsonb(normalizedLineItems),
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
    payment: {
      txHash: string;
      amount: bigint | string | number;
      payerPublicKey: string;
      ledger: number;
      paidAt: Date;
    },
    receivedAmount: bigint | string | number,
    paid: boolean,
  ): Promise<Invoice | undefined> {
    await this.ensureSchema();
    const paymentStroops = amountToStroops(payment.amount);
    const receivedStroops = amountToStroops(receivedAmount);
    const normalizedPayment: InvoicePaymentRecord = {
      txHash: payment.txHash,
      amount: paymentStroops,
      payerPublicKey: payment.payerPublicKey,
      ledger: payment.ledger,
      paidAt: payment.paidAt instanceof Date ? payment.paidAt : new Date(payment.paidAt),
    };
    const result = await pool.query(
      `UPDATE invoices
       SET payments = COALESCE(payments, '[]'::jsonb) || $2::jsonb,
           received_amount = $3,
           received_amount_stroops = $4,
           status = CASE WHEN $5 THEN 'PAID' ELSE status END,
           payment_tx_hash = CASE WHEN $5 THEN $6 ELSE payment_tx_hash END,
           payer_public_key = CASE WHEN $5 THEN $7 ELSE payer_public_key END,
           ledger = CASE WHEN $5 THEN $8 ELSE ledger END,
           paid_at = CASE WHEN $5 THEN $9 ELSE paid_at END
       WHERE id = $1
       RETURNING *`,
      [
        id,
        JSON.stringify([serializePaymentForJsonb(normalizedPayment)]),
        stroopsToDecimal(receivedStroops),
        receivedStroops.toString(),
        paid,
        normalizedPayment.txHash,
        normalizedPayment.payerPublicKey,
        normalizedPayment.ledger,
        normalizedPayment.paidAt,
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

  // Mark expired invoices
  async markExpiredInvoices(): Promise<number> {
    await this.ensureSchema();
    const result = await pool.query(
      `UPDATE invoices 
       SET status = 'EXPIRED' 
       WHERE status = 'PENDING' AND expires_at < NOW()
       RETURNING id`
    );

    const count = result.rowCount || 0;
    if (count > 0) {
      console.log(`⏰ Marked ${count} invoices as expired in Postgres`);
    }

    return count;
  }

  // Map database row to Invoice interface
  private mapRow(row: any): Invoice {
    return {
      id: row.id,
      sellerPublicKey: row.seller_public_key,
      sellerMuxedAddress: row.seller_muxed_address || undefined,
      sellerEmail: row.seller_email || undefined,
      amount: parseStoredStroops(row.amount_stroops, row.amount),
      lineItems: Array.isArray(row.line_items)
        ? row.line_items.map((item: any) => ({
            label: String(item.label),
            quantity: Number(item.quantity),
            unitPrice: parseStoredStroops(item.unitPriceStroops, item.unitPrice),
          }))
        : undefined,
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
      payments: Array.isArray(row.payments)
        ? row.payments.map((payment: any) => ({
            txHash: String(payment.txHash),
            amount: parseStoredStroops(payment.amountStroops, payment.amount),
            payerPublicKey: String(payment.payerPublicKey),
            ledger: Number(payment.ledger),
            paidAt: new Date(payment.paidAt),
          }))
        : [],
      receivedAmount: parseStoredStroops(row.received_amount_stroops, row.received_amount ?? '0'),
    };
  }
}

export default new PostgresStorage();
