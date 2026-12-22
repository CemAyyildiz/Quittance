// In-memory storage - Database yerine MVP için
import { v4 as uuidv4 } from 'uuid';
import { normalizeAssetCode } from '../utils/asset-helpers';
import { invoicePaidBy, receiptSortTime } from '../utils/payer-lookup';

export type InvoiceStatus =
  | 'PENDING'
  | 'PAID'
  | 'REFUNDED'
  | 'EXPIRED'
  | 'CANCELLED'
  | 'UNCOLLECTIBLE';

export interface Invoice {
  id: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  sellerName?: string;
  sellerEmail?: string;
  amount: number;
  lineItems?: Array<{ label: string; quantity: number; unitPrice: number }>;
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  description?: string;
  customerName?: string;
  customerEmail?: string;
  status: InvoiceStatus;
  paymentTxHash?: string;
  anchoringTxHash?: string;
  paymentLedger?: number;
  payerPublicKey?: string;
  ledger?: number;
  createdAt: Date;
  paidAt?: Date;
  refundTxHash?: string;
  refundedAt?: Date;
  refundLedger?: number;
  expiresAt: Date;
  /** Expiry at creation (or before the one allowed extension). */
  originalExpiresAt: Date;
  /** True after the seller has used the one allowed extension. */
  expiryExtended: boolean;
  payments: Array<{ txHash: string; amount: string; payerPublicKey: string; ledger: number; paidAt: Date }>;
  receivedAmount: string;
}

export type StatusEventStatus =
  | 'CREATED'
  | 'PARTIALLY_PAID'
  | 'PAID'
  | 'EXTENDED'
  | 'VOIDED'
  | 'REFUNDED'
  | 'EXPIRED'
  | 'UNCOLLECTIBLE';

export interface StatusEvent {
  status: StatusEventStatus;
  at: Date;
  txHash?: string;
}

function statusEventFor(
  status: Invoice['status'],
): StatusEventStatus {
  switch (status) {
    case 'PENDING':
      return 'CREATED';
    case 'PAID':
      return 'PAID';
    case 'REFUNDED':
      return 'REFUNDED';
    case 'EXPIRED':
      return 'EXPIRED';
    case 'CANCELLED':
      return 'VOIDED';
    case 'UNCOLLECTIBLE':
      return 'UNCOLLECTIBLE';
  }
}

class MemoryStorage {
  private invoices: Map<string, Invoice> = new Map();
  private invoicesByMemo: Map<string, string> = new Map(); // memo -> invoice id
  private invoicesByTxHash: Map<string, string> = new Map(); // tx hash -> invoice id
  private invoicesByPayer: Map<string, Set<string>> = new Map(); // payer -> invoice ids
  private statusHistory: Map<string, StatusEvent[]> = new Map();

  private payerAccounts(invoice: Invoice): string[] {
    const accounts = new Set<string>();
    if (invoice.payerPublicKey) accounts.add(invoice.payerPublicKey);
    for (const payment of invoice.payments ?? []) {
      if (payment.payerPublicKey) accounts.add(payment.payerPublicKey);
    }
    return Array.from(accounts);
  }

  private unindexPayer(invoice: Invoice): void {
    for (const account of this.payerAccounts(invoice)) {
      const ids = this.invoicesByPayer.get(account);
      if (!ids) continue;
      ids.delete(invoice.id);
      if (ids.size === 0) this.invoicesByPayer.delete(account);
    }
  }

  private indexPayer(invoice: Invoice): void {
    for (const account of this.payerAccounts(invoice)) {
      let ids = this.invoicesByPayer.get(account);
      if (!ids) {
        ids = new Set();
        this.invoicesByPayer.set(account, ids);
      }
      ids.add(invoice.id);
    }
  }

  // Create invoice
  createInvoice(data: Partial<Invoice>): Invoice {
    const expiresAt = data.expiresAt || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const invoice: Invoice = {
      id: data.id || uuidv4(),
      sellerPublicKey: data.sellerPublicKey!,
      sellerMuxedAddress: data.sellerMuxedAddress,
      sellerName: data.sellerName,
      sellerEmail: data.sellerEmail,
      amount: data.amount!,
      assetCode: normalizeAssetCode(data.assetCode),
      assetIssuer: data.assetIssuer,
      memo: data.memo!,
      description: data.description,
      lineItems: data.lineItems ? [...data.lineItems] : undefined,
      customerName: data.customerName,
      customerEmail: data.customerEmail,
      status: 'PENDING',
      createdAt: new Date(),
      expiresAt,
      originalExpiresAt: data.originalExpiresAt || expiresAt,
      expiryExtended: data.expiryExtended ?? false,
      payments: data.payments ?? [],
      receivedAmount: data.receivedAmount ?? '0',
    };

    this.invoices.set(invoice.id, invoice);
    this.invoicesByMemo.set(invoice.memo, invoice.id);
    this.indexPayer(invoice);
    this.appendStatusEvent(invoice.id, 'CREATED');

    console.log('✅ Invoice created in memory:', invoice.id);
    return invoice;
  }

  // Called only after the complete backup has been validated. Keep both
  // lookup indexes in sync with the restored rows.
  importInvoices(invoices: Invoice[]): void {
    for (const invoice of invoices) {
      const previous = this.invoices.get(invoice.id);
      if (previous) this.unindexPayer(previous);
      this.invoices.set(invoice.id, invoice);
      this.invoicesByMemo.set(invoice.memo, invoice.id);
      this.indexPayer(invoice);
      if (invoice.paymentTxHash) {
        this.invoicesByTxHash.set(invoice.paymentTxHash, invoice.id);
      }
    }
  }

  // Get invoice by ID
  getInvoiceById(id: string): Invoice | undefined {
    return this.invoices.get(id);
  }

  // Get invoice by memo
  getInvoiceByMemo(memo: string): Invoice | undefined {
    const id = this.invoicesByMemo.get(memo);
    return id ? this.invoices.get(id) : undefined;
  }

  // Get the invoice that already stored this transaction hash, if any
  getInvoiceByTxHash(txHash: string): Invoice | undefined {
    const id = this.invoicesByTxHash.get(txHash);
    return id ? this.invoices.get(id) : undefined;
  }

  /**
   * Append a lifecycle event. Identical transitions issued in the same
   * request (same status, same transaction hash, effectively the same
   * instant) collapse into one row instead of producing duplicates.
   */
  appendStatusEvent(
    invoiceId: string,
    status: StatusEventStatus,
    txHash?: string,
    at: Date = new Date(),
  ): StatusEvent | undefined {
    if (!this.invoices.has(invoiceId)) return undefined;

    const events = this.statusHistory.get(invoiceId) ?? [];
    const last = events[events.length - 1];
    if (
      last &&
      last.status === status &&
      (last.txHash ?? undefined) === (txHash ?? undefined) &&
      Math.abs(at.getTime() - last.at.getTime()) < 100
    ) {
      return last;
    }

    const event: StatusEvent = {
      status,
      at,
      ...(txHash ? { txHash } : {}),
    };
    events.push(event);
    this.statusHistory.set(invoiceId, events);
    return event;
  }

  /** All events for an invoice, oldest first. Never includes customer PII. */
  getStatusHistory(invoiceId: string): StatusEvent[] {
    const events = this.statusHistory.get(invoiceId) ?? [];
    return events
      .map((event) => ({ ...event, at: new Date(event.at) }))
      .sort((a, b) => a.at.getTime() - b.at.getTime());
  }

  // Update invoice
  updateInvoice(id: string, updates: Partial<Invoice>): Invoice | undefined {
    const invoice = this.invoices.get(id);
    if (!invoice) return undefined;

    const updated = { ...invoice, ...updates };
    this.unindexPayer(invoice);
    this.invoices.set(id, updated);
    this.indexPayer(updated);

    if (updates.status && updates.status !== invoice.status) {
      this.appendStatusEvent(id, statusEventFor(updates.status), updates.paymentTxHash);
    }

    console.log('✅ Invoice updated:', id);
    return updated;
  }

  // Mark as paid
  markAsPaid(
    id: string,
    txHash: string,
    payerPublicKey: string,
    meta?: { ledger?: number; paidAt?: Date }
  ): Invoice | undefined {
    const existing = this.invoices.get(id);
    if (!existing) {
      return undefined;
    }

    // Once an invoice is paid, later matching payments must not replace the
    // first transaction hash, payer, ledger, or paid timestamp.
    if (existing.status === 'PAID') {
      return existing;
    }

    if (meta?.ledger === undefined || meta?.ledger === null || !Number.isFinite(meta.ledger)) {
      throw new Error('Ledger sequence is required to mark invoice as paid');
    }

    const paidAtDate = meta?.paidAt ?? new Date();
    const invoice = this.updateInvoice(id, {
      status: 'PAID',
      paymentTxHash: txHash,
      payerPublicKey,
      paidAt: paidAtDate,
      ledger: meta.ledger,
    });

    // Remember the hash so it cannot settle a second invoice later.
    if (invoice) {
      this.invoicesByTxHash.set(txHash, id);
    }

    return invoice;
  }

  recordPayment(
    id: string,
    payment: Invoice['payments'][number],
    receivedAmount: string,
    paid: boolean,
  ): Invoice | undefined {
    const existing = this.invoices.get(id);
    if (!existing) return undefined;

    const updated = this.updateInvoice(id, {
      payments: [...existing.payments, payment],
      receivedAmount,
      ...(paid
        ? {
            status: 'PAID',
            paymentTxHash: payment.txHash,
            payerPublicKey: payment.payerPublicKey,
            ledger: payment.ledger,
            paidAt: payment.paidAt,
          }
        : {}),
    });
    if (updated) this.invoicesByTxHash.set(payment.txHash, id);
    return updated;
  }

  markAsRefunded(
    id: string,
    refundTxHash: string,
    meta?: { ledger?: number; refundedAt?: Date }
  ): Invoice | undefined {
    const invoice = this.updateInvoice(id, {
      status: 'REFUNDED',
      refundTxHash,
      refundedAt: meta?.refundedAt ?? new Date(),
      refundLedger: meta?.ledger,
    });
    if (invoice) this.invoicesByTxHash.set(refundTxHash, id);
    return invoice;
  }

  markUncollectible(id: string): Invoice | undefined {
    const invoice = this.invoices.get(id);
    if (!invoice || invoice.status !== 'PENDING') return invoice;
    return this.updateInvoice(id, { status: 'UNCOLLECTIBLE' });
  }

  // Get all invoices
  getAllInvoices(filter?: { status?: string }): Invoice[] {
    let invoices = Array.from(this.invoices.values());

    if (filter?.status) {
      invoices = invoices.filter(inv => inv.status === filter.status);
    }

    return invoices.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  getInvoicesByPayer(
    payerPublicKey: string,
    pagination: { limit: number; offset: number },
  ): { invoices: Invoice[]; total: number } {
    const ids = this.invoicesByPayer.get(payerPublicKey);
    const matched = Array.from(ids ?? [])
      .map((id) => this.invoices.get(id))
      .filter((invoice): invoice is Invoice => invoice !== undefined && invoicePaidBy(invoice, payerPublicKey))
      .sort((a, b) => receiptSortTime(b) - receiptSortTime(a));

    return {
      invoices: matched.slice(pagination.offset, pagination.offset + pagination.limit),
      total: matched.length,
    };
  }

  // Get stats
  getStats(sellerPublicKey: string): any {
    const invoices = Array.from(this.invoices.values()).filter(
      inv => inv.sellerPublicKey === sellerPublicKey
    );

    return {
      total_invoices: invoices.length,
      paid_invoices: invoices.filter(inv => inv.status === 'PAID').length,
      pending_invoices: invoices.filter(inv => inv.status === 'PENDING').length,
      expired_invoices: invoices.filter(inv => inv.status === 'EXPIRED').length,
      uncollectible_invoices: invoices.filter(inv => inv.status === 'UNCOLLECTIBLE').length,
      total_revenue: invoices
        .filter(inv => inv.status === 'PAID')
        .reduce((sum, inv) => sum + inv.amount, 0),
      asset_code: 'XLM',
    };
  }

  // Mark expired invoices
  markExpiredInvoices(): number {
    const now = new Date();
    let count = 0;

    this.invoices.forEach((invoice) => {
      if (invoice.status === 'PENDING' && invoice.expiresAt < now) {
        invoice.status = 'EXPIRED';
        this.appendStatusEvent(invoice.id, 'EXPIRED');
        count++;
      }
    });

    if (count > 0) {
      console.log(`⏰ Marked ${count} invoices as expired`);
    }

    return count;
  }

  // Clear all data (for testing)
  clear() {
    this.invoices.clear();
    this.invoicesByMemo.clear();
    this.invoicesByTxHash.clear();
    this.invoicesByPayer.clear();
    this.statusHistory.clear();
    console.log('🗑️ Memory storage cleared');
  }

  // Get size
  size(): number {
    return this.invoices.size;
  }
}

export default new MemoryStorage();
