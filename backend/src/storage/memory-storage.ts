// In-memory storage - Database yerine MVP için
import { v4 as uuidv4 } from 'uuid';
import { normalizeAssetCode } from '../utils/asset-helpers';
import { formatStroopsDecimal, normalizeStroops } from '../utils/amount-compare';
import { invoicePaidBy, receiptSortTime } from '../utils/payer-lookup';
import logger from '../utils/log';
import invoiceEvents from '../events/invoice-event-bus';
import type {
  WebhookAttemptLog,
  WebhookDestination,
  WebhookOutboxInsert,
  WebhookOutboxRow,
} from '../services/webhook-types';
import { currentSellerActor, currentActingSeller } from '../auth/seller-actor';

const MAX_WEBHOOK_OUTBOX_ENTRIES = 10_000;
const WEBHOOK_OUTBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_WEBHOOK_ATTEMPTS_PER_DELIVERY = 100;

export type InvoiceStatus =
  | 'PENDING'
  | 'ESCROWED'
  | 'PAID'
  | 'CLAIMABLE'
  | 'REFUNDED'
  | 'PARTIALLY_REFUNDED'
  | 'EXPIRED'
  | 'CANCELLED'
  | 'UNCOLLECTIBLE';

/** Batch anchor metadata stored on each invoice in the batch. */
export interface BatchAnchorRecord {
  root: string;
  txHash: string;
  leafIndex: number;
  leafCount: number;
  proof: string[];
}

export interface Invoice {
  id: string;
  settlement?: 'classic' | 'escrow';
  escrowContractId?: string;
  tokenContractAddress?: string;
  escrowInvoiceKey?: string;
  holdSecs?: number;
  releaseAfter?: number;
  escrowCreateTxHash?: string;
  fundingTxHash?: string;
  releaseTxHash?: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  sellerName?: string;
  sellerEmail?: string;
  /** Canonical amount in stroops (1 XLM = 10,000,000 stroops). */
  amount: bigint;
  lineItems?: Array<{ label: string; quantity: number; unitPrice: bigint }>;
  assetCode: string;
  assetIssuer?: string;
  sponsorshipEnabled?: boolean;
  memo: string;
  description?: string;
  customerName?: string;
  customerEmail?: string;
  status: InvoiceStatus;
  paymentTxHash?: string;
  claimableBalanceId?: string;
  claimTxHash?: string;
  claimableReclaimAt?: Date;
  claimableReclaimedAt?: Date;
  anchoringTxHash?: string;
  batchAnchor?: BatchAnchorRecord;
  paymentLedger?: number;
  payerPublicKey?: string;
  ledger?: number;
  createdAt: Date;
  paidAt?: Date;
  refundTxHash?: string;
  refundedAt?: Date;
  refundLedger?: number;
  refunds?: InvoiceRefund[];
  /** Refunded amount in stroops. */
  refundedAmount?: bigint;
  expiresAt: Date;
  /** Expiry at creation (or before the one allowed extension). */
  originalExpiresAt: Date;
  /** True after the seller has used the one allowed extension. */
  expiryExtended: boolean;
  payments: Array<{ txHash: string; amount: bigint; payerPublicKey: string; ledger: number; paidAt: Date }>;
  /** Canonical amount received in stroops. */
  receivedAmount: bigint;
  /** Set when this invoice was created by indexing a recurring charge event. */
  recurringSubscriptionId?: string;
  recurringPeriod?: number;
  /** Proof of the on-chain recurring charge (usually the charge tx hash). */
  recurringProof?: string;
  /** Optional payee split for escrow invoices. When absent, seller is sole payee. */
  payees?: Array<{ address: string; bps: number }>;
  feeSponsorshipEnabled?: boolean;
}

export interface InvoiceRefund {
  txHash: string;
  paymentTxHash: string;
  /** Refunded amount in stroops. */
  amount: bigint;
  ledger: number;
  refundedAt: Date;
}

export type InvoiceRefundInput = Omit<InvoiceRefund, 'amount' | 'refundedAt'> & {
  amount: bigint | string | number;
  refundedAt: Date | string;
};

export type StatusEventStatus =
  | 'CREATED'
  | 'ESCROWED'
  | 'PARTIALLY_PAID'
  | 'PAID'
  | 'CLAIMABLE'
  | 'EXTENDED'
  | 'VOIDED'
  | 'REFUNDED'
  | 'PARTIALLY_REFUNDED'
  | 'EXPIRED'
  | 'UNCOLLECTIBLE'
  | 'EMAIL_SENT';

export interface StatusEvent {
  status: StatusEventStatus;
  at: Date;
  txHash?: string;
  /** Extra non-PII context, e.g. the email template for EMAIL_SENT. */
  /** Delegate wallet that made the change while acting for the seller. */
  actor?: string;
  detail?: string;
}

export type UnmatchedPaymentReason = 'overpaid' | 'wrong-asset' | 'late' | 'invoice-closed' | 'unknown-memo';
export type UnmatchedPaymentStatus = 'open' | 'refunded' | 'dismissed' | 'applied';
export interface UnmatchedPayment {
  id: string;
  sellerPublicKey: string;
  txHash: string;
  ledger: number;
  payerPublicKey: string;
  assetCode: string;
  assetIssuer?: string;
  amount: string;
  memo?: string;
  invoiceId?: string;
  reason: UnmatchedPaymentReason;
  status: UnmatchedPaymentStatus;
  resolutionNote?: string;
  refundTxHash?: string;
  createdAt: Date;
  resolvedAt?: Date;
}

function statusEventFor(
  status: Invoice['status'],
): StatusEventStatus {
  switch (status) {
    case 'PENDING':
      return 'CREATED';
    case 'ESCROWED':
      return 'ESCROWED';
    case 'PAID':
      return 'PAID';
    case 'CLAIMABLE':
      return 'CLAIMABLE';
    case 'REFUNDED':
      return 'REFUNDED';
    case 'PARTIALLY_REFUNDED':
      return 'PARTIALLY_REFUNDED';
    case 'EXPIRED':
      return 'EXPIRED';
    case 'CANCELLED':
      return 'VOIDED';
    case 'UNCOLLECTIBLE':
      return 'UNCOLLECTIBLE';
  }
}

/** The delegate wallet of the current request, when it acts for another seller. */
function delegateActor(): string | undefined {
  const actor = currentSellerActor();
  return actor && actor !== currentActingSeller() ? actor : undefined;
}

export class MemoryStorage {
  private invoices: Map<string, Invoice> = new Map();
  private invoicesByMemo: Map<string, string> = new Map(); // memo -> invoice id
  private invoicesByTxHash: Map<string, string> = new Map(); // tx hash -> invoice id
  private statusHistory: Map<string, StatusEvent[]> = new Map();
  private webhookOutbox: Map<string, WebhookOutboxRow> = new Map();
  private webhookAttempts: Map<string, WebhookAttemptLog[]> = new Map();
  private webhookDestinations: Map<string, WebhookDestination> = new Map();
  private lastOutboxRetentionPrune = 0;

  private pruneWebhookOutbox(now: number): void {
    if (now - this.lastOutboxRetentionPrune >= 60_000) {
      const cutoff = now - WEBHOOK_OUTBOX_RETENTION_MS;
      for (const [id, row] of this.webhookOutbox) {
        if (row.createdAt.getTime() < cutoff) {
          this.webhookOutbox.delete(id);
          this.webhookAttempts.delete(id);
        }
      }
      this.lastOutboxRetentionPrune = now;
    }

    while (this.webhookOutbox.size > MAX_WEBHOOK_OUTBOX_ENTRIES) {
      const oldestId = this.webhookOutbox.keys().next().value;
      if (oldestId === undefined) break;
      this.webhookOutbox.delete(oldestId);
      this.webhookAttempts.delete(oldestId);
    }
  }

  private cloneOutboxRow(row: WebhookOutboxRow): WebhookOutboxRow {
    return {
      ...row,
      createdAt: new Date(row.createdAt),
      nextAttemptAt: new Date(row.nextAttemptAt),
      leaseExpiresAt: row.leaseExpiresAt ? new Date(row.leaseExpiresAt) : undefined,
      deliveredAt: row.deliveredAt ? new Date(row.deliveredAt) : undefined,
      deadLetteredAt: row.deadLetteredAt ? new Date(row.deadLetteredAt) : undefined,
    };
  }

  private cloneDestination(destination: WebhookDestination): WebhookDestination {
    return {
      ...destination,
      eventTypes: [...destination.eventTypes],
      previousSecretExpiresAt: destination.previousSecretExpiresAt
        ? new Date(destination.previousSecretExpiresAt)
        : undefined,
      autoDisabledAt: destination.autoDisabledAt
        ? new Date(destination.autoDisabledAt)
        : undefined,
      createdAt: new Date(destination.createdAt),
      updatedAt: new Date(destination.updatedAt),
    };
  }

  private insertOutboxRow(row: WebhookOutboxInsert): WebhookOutboxRow {
    const now = new Date();
    const createdAt = row.createdAt ? new Date(row.createdAt) : now;
    const stored: WebhookOutboxRow = {
      id: row.id ?? uuidv4(),
      eventId: row.eventId,
      type: row.type,
      payload: row.payload,
      version: row.version ?? 1,
      sellerPublicKey: row.sellerPublicKey,
      invoiceId: row.invoiceId,
      destinationId: row.destinationId ?? null,
      status: row.status ?? 'pending',
      attempts: row.attempts ?? 0,
      createdAt,
      nextAttemptAt: row.nextAttemptAt ? new Date(row.nextAttemptAt) : createdAt,
      leaseOwner: row.leaseOwner,
      leaseExpiresAt: row.leaseExpiresAt ? new Date(row.leaseExpiresAt) : undefined,
      lastError: row.lastError,
      deliveredAt: row.deliveredAt ? new Date(row.deliveredAt) : undefined,
      deadLetteredAt: row.deadLetteredAt ? new Date(row.deadLetteredAt) : undefined,
    };
    this.webhookOutbox.set(stored.id, stored);
    this.pruneWebhookOutbox(Date.now());
    return this.cloneOutboxRow(stored);
  }

  private unmatchedPayments = new Map<string, UnmatchedPayment>();
  private unmatchedPaymentsByHash = new Map<string, string>();

  recordUnmatchedPayment(data: Omit<UnmatchedPayment, 'id' | 'status' | 'createdAt'>): UnmatchedPayment {
    const existingId = this.unmatchedPaymentsByHash.get(data.txHash);
    if (existingId) return this.unmatchedPayments.get(existingId)!;
    const record: UnmatchedPayment = { ...data, id: uuidv4(), status: 'open', createdAt: new Date() };
    this.unmatchedPayments.set(record.id, record);
    this.unmatchedPaymentsByHash.set(record.txHash, record.id);
    return record;
  }

  listUnmatchedPayments(sellerPublicKey: string, limit = 50, offset = 0, invoiceId?: string): UnmatchedPayment[] {
    return [...this.unmatchedPayments.values()]
      .filter((entry) => entry.sellerPublicKey === sellerPublicKey && (!invoiceId || entry.invoiceId === invoiceId))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
      .slice(Math.max(0, offset), Math.max(0, offset) + Math.min(101, Math.max(1, limit)))
      .map((entry) => ({ ...entry, createdAt: new Date(entry.createdAt), ...(entry.resolvedAt ? { resolvedAt: new Date(entry.resolvedAt) } : {}) }));
  }

  countUnmatchedPayments(sellerPublicKey: string, invoiceId?: string): { total: number; open: number } {
    const entries = [...this.unmatchedPayments.values()].filter((entry) => entry.sellerPublicKey === sellerPublicKey && (!invoiceId || entry.invoiceId === invoiceId));
    return { total: entries.length, open: entries.filter((entry) => entry.status === 'open').length };
  }

  resolveUnmatchedPayment(id: string, sellerPublicKey: string, resolution: { status: 'refunded' | 'dismissed' | 'applied'; note?: string; refundTxHash?: string }): UnmatchedPayment | undefined {
    const entry = this.unmatchedPayments.get(id);
    if (!entry || entry.sellerPublicKey !== sellerPublicKey || entry.status !== 'open') return undefined;
    if (resolution.refundTxHash && [...this.unmatchedPayments.values()].some((existing) => existing.refundTxHash === resolution.refundTxHash)) return undefined;
    const updated = { ...entry, status: resolution.status, ...(resolution.note ? { resolutionNote: resolution.note } : {}), ...(resolution.refundTxHash ? { refundTxHash: resolution.refundTxHash } : {}), resolvedAt: new Date() };
    this.unmatchedPayments.set(id, updated);
    return { ...updated };
  }

  getUnmatchedPayment(id: string, sellerPublicKey: string): UnmatchedPayment | undefined {
    const entry = this.unmatchedPayments.get(id);
    return entry?.sellerPublicKey === sellerPublicKey ? { ...entry } : undefined;
  }

  applyUnmatchedPayment(id: string, sellerPublicKey: string): { invoice: Invoice; unmatchedPayment: UnmatchedPayment } | undefined {
    const entry = this.getUnmatchedPayment(id, sellerPublicKey);
    if (!entry || entry.status !== 'open' || entry.reason !== 'late' || !entry.invoiceId) return undefined;
    const invoice = this.invoices.get(entry.invoiceId);
    if (!invoice || invoice.sellerPublicKey !== sellerPublicKey || !['PENDING', 'EXPIRED'].includes(invoice.status)) return undefined;
    const total = normalizeStroops(invoice.amount);
    const received = normalizeStroops(invoice.receivedAmount);
    const entryStroops = normalizeStroops(entry.amount);
    const remaining = total > received ? total - received : 0n;
    if (entryStroops !== remaining || invoice.assetCode !== entry.assetCode || (invoice.assetIssuer ?? '') !== (entry.assetIssuer ?? '') || this.invoicesByTxHash.has(entry.txHash)) return undefined;
    const receivedAmount = received + entryStroops;
    const updated = this.recordPayment(invoice.id, { txHash: entry.txHash, amount: entryStroops, payerPublicKey: entry.payerPublicKey, ledger: entry.ledger, paidAt: entry.createdAt }, receivedAmount, true);
    if (!updated) return undefined;
    const unmatchedPayment = this.resolveUnmatchedPayment(id, sellerPublicKey, { status: 'applied' });
    return unmatchedPayment ? { invoice: updated, unmatchedPayment } : undefined;
  }

  private normalizeLineItems(
    lineItems: Invoice['lineItems'],
  ): Invoice['lineItems'] {
    if (!lineItems || lineItems.length === 0) return undefined;
    return lineItems.map((line) => ({
      label: line.label,
      quantity: Number(line.quantity),
      unitPrice: normalizeStroops(line.unitPrice),
    }));
  }

  private normalizePayments(payments: Invoice['payments']): Invoice['payments'] {
    return payments.map((payment) => ({
      ...payment,
      amount: normalizeStroops(payment.amount),
      paidAt: new Date(payment.paidAt),
    }));
  }

  // Create invoice
  createInvoice(data: Partial<Invoice>, outboxEvents?: WebhookOutboxInsert[]): Invoice {
    if (data.memo && this.getInvoiceByMemo(data.memo)?.status === 'PENDING') {
      throw new Error('An invoice with that memo already exists');
    }
    const expiresAt = data.expiresAt || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const invoice: Invoice = {
      id: data.id || uuidv4(),
      ...(data.settlement ? { settlement: data.settlement } : {}),
      ...(data.escrowContractId ? { escrowContractId: data.escrowContractId } : {}),
      ...(data.tokenContractAddress ? { tokenContractAddress: data.tokenContractAddress } : {}),
      ...(data.escrowInvoiceKey ? { escrowInvoiceKey: data.escrowInvoiceKey } : {}),
      ...(data.holdSecs !== undefined ? { holdSecs: data.holdSecs } : {}),
      ...(data.releaseAfter !== undefined ? { releaseAfter: data.releaseAfter } : {}),
      ...(data.escrowCreateTxHash ? { escrowCreateTxHash: data.escrowCreateTxHash } : {}),
      ...(data.fundingTxHash ? { fundingTxHash: data.fundingTxHash } : {}),
      ...(data.releaseTxHash ? { releaseTxHash: data.releaseTxHash } : {}),
      sellerPublicKey: data.sellerPublicKey!,
      sellerMuxedAddress: data.sellerMuxedAddress,
      sellerName: data.sellerName,
      sellerEmail: data.sellerEmail,
      amount: normalizeStroops(data.amount),
      assetCode: normalizeAssetCode(data.assetCode),
      assetIssuer: data.assetIssuer,
      ...(data.sponsorshipEnabled === true ? { sponsorshipEnabled: true } : {}),
      ...(data.feeSponsorshipEnabled === true ? { feeSponsorshipEnabled: true } : {}),
      memo: data.memo!,
      description: data.description,
      lineItems: data.lineItems?.length ? this.normalizeLineItems(data.lineItems) : undefined,
      customerName: data.customerName,
      customerEmail: data.customerEmail,
      status: 'PENDING',
      createdAt: data.createdAt ? new Date(data.createdAt) : new Date(),
      recurringSubscriptionId: data.recurringSubscriptionId,
      recurringPeriod: data.recurringPeriod,
      recurringProof: data.recurringProof,
      expiresAt,
      originalExpiresAt: data.originalExpiresAt || expiresAt,
      expiryExtended: data.expiryExtended ?? false,
      payments: data.payments ? this.normalizePayments(data.payments) : [],
      receivedAmount: normalizeStroops(data.receivedAmount),
      refunds: (data.refunds ?? []).map((refund) => ({
        ...refund,
        amount: normalizeStroops(refund.amount),
        refundedAt: new Date(refund.refundedAt),
      })),
      refundedAmount: normalizeStroops(data.refundedAmount ?? 0n),
      ...(data.payees && data.payees.length > 0 ? { payees: [...data.payees] } : {}),
    };

    this.invoices.set(invoice.id, invoice);
    this.invoicesByMemo.set(invoice.memo, invoice.id);
    this.appendStatusEvent(invoice.id, 'CREATED');
    invoiceEvents.publish('created', invoice);
    if (outboxEvents) {
      for (const event of outboxEvents) this.insertOutboxRow(event);
    }

    logger.info('Invoice created in memory', { invoiceId: invoice.id });
    return invoice;
  }

  /**
   * Insert a whole batch or none of it (#1266). Memo collisions are
   * checked before the first insert; the loop is synchronous, so no other
   * request can observe a partial batch, and if a row still throws, the
   * rows already inserted are removed from every index.
   */
  createInvoicesBatch(data: Partial<Invoice>[]): Invoice[] {
    const claimed = new Set<string>();
    for (const row of data) {
      if (row.memo) {
        if (claimed.has(row.memo) || this.getInvoiceByMemo(row.memo)?.status === 'PENDING') {
          throw new Error('An invoice with that memo already exists');
        }
        claimed.add(row.memo);
      }
    }
    const created: Invoice[] = [];
    try {
      for (const row of data) {
        created.push(this.createInvoice(row));
      }
      return created;
    } catch (error) {
      for (const invoice of created) {
        this.invoices.delete(invoice.id);
        if (this.invoicesByMemo.get(invoice.memo) === invoice.id) {
          this.invoicesByMemo.delete(invoice.memo);
        }
        this.statusHistory.delete(invoice.id);
      }
      throw error;
    }
  }

  // Called only after the complete backup has been validated. Keep both
  // lookup indexes in sync with the restored rows.
  importInvoices(invoices: Invoice[]): void {
    const normalized = invoices.map((invoice) => ({
      ...invoice,
      amount: normalizeStroops(invoice.amount),
      lineItems: this.normalizeLineItems(invoice.lineItems),
      payments: this.normalizePayments(invoice.payments ?? []),
      receivedAmount: normalizeStroops(invoice.receivedAmount),
      refunds: (invoice.refunds ?? []).map((refund) => ({
        ...refund,
        amount: normalizeStroops(refund.amount),
        refundedAt: new Date(refund.refundedAt),
      })),
      refundedAmount: normalizeStroops(invoice.refundedAmount ?? 0n),
    }));
    const pendingMemos = new Set([...this.invoices.values()].filter(invoice => invoice.status === 'PENDING').map(invoice => invoice.memo));
    const imported = new Set(this.invoices.keys());
    for (const invoice of normalized) {
      if (imported.has(invoice.id)) continue;
      if (invoice.status === 'PENDING') {
        if (pendingMemos.has(invoice.memo)) throw new Error('An invoice with that memo already exists');
        pendingMemos.add(invoice.memo);
      }
      imported.add(invoice.id);
    }
    for (const invoice of normalized) {
      if (this.invoices.has(invoice.id)) continue;
      this.invoices.set(invoice.id, invoice);
      const prior = this.getInvoiceByMemo(invoice.memo);
      if (!prior || invoice.status === 'PENDING' || (prior.status !== 'PENDING' && invoice.createdAt >= prior.createdAt)) {
        this.invoicesByMemo.set(invoice.memo, invoice.id);
      }
      if (invoice.paymentTxHash) {
        this.invoicesByTxHash.set(invoice.paymentTxHash, invoice.id);
      }
      if (invoice.refundTxHash) this.invoicesByTxHash.set(invoice.refundTxHash, invoice.id);
      for (const payment of invoice.payments) this.invoicesByTxHash.set(payment.txHash, invoice.id);
      if (invoice.claimTxHash) this.invoicesByTxHash.set(invoice.claimTxHash, invoice.id);
      const hash = invoice.status === 'REFUNDED' ? invoice.refundTxHash : invoice.paymentTxHash;
      this.appendStatusEvent(invoice.id, statusEventFor(invoice.status), hash);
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
    detail?: string,
  ): StatusEvent | undefined {
    if (!this.invoices.has(invoiceId)) return undefined;

    const events = this.statusHistory.get(invoiceId) ?? [];
    const last = events[events.length - 1];
    if (
      last &&
      last.status === status &&
      (last.txHash ?? undefined) === (txHash ?? undefined) &&
      (last.detail ?? undefined) === (detail ?? undefined) &&
      (last.actor ?? undefined) === (delegateActor() ?? undefined) &&
      Math.abs(at.getTime() - last.at.getTime()) < 100
    ) {
      return last;
    }

    const event: StatusEvent = {
      status,
      at,
      ...(txHash ? { txHash } : {}),
      ...(delegateActor() ? { actor: delegateActor() } : {}),
      ...(detail ? { detail } : {}),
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

    const extending = updates.expiryExtended === true && updates.expiresAt !== undefined;
    if (extending && (invoice.expiryExtended || (invoice.status !== 'PENDING' && invoice.status !== 'EXPIRED'))) {
      return undefined;
    }
    const updated: Invoice = {
      ...invoice,
      ...updates,
      ...(updates.lineItems !== undefined
        ? { lineItems: this.normalizeLineItems(updates.lineItems) }
        : {}),
      ...(updates.payments !== undefined
        ? { payments: this.normalizePayments(updates.payments) }
        : {}),
      ...(updates.amount !== undefined ? { amount: normalizeStroops(updates.amount) } : {}),
      ...(updates.receivedAmount !== undefined
        ? { receivedAmount: normalizeStroops(updates.receivedAmount) }
        : {}),
      ...(updates.refunds !== undefined
        ? { refunds: updates.refunds.map((refund) => ({
            ...refund,
            amount: normalizeStroops(refund.amount),
            refundedAt: new Date(refund.refundedAt),
          })) }
        : {}),
      ...(updates.refundedAmount !== undefined
        ? { refundedAmount: normalizeStroops(updates.refundedAmount) }
        : {}),
    };
    if (extending) updated.status = 'PENDING';
    const memoOwner = this.getInvoiceByMemo(updated.memo);
    if (updated.status === 'PENDING' && memoOwner?.status === 'PENDING' && memoOwner.id !== id) {
      throw new Error('An invoice with that memo already exists');
    }
    this.invoices.set(id, updated);
    if (updated.status === 'PENDING') this.invoicesByMemo.set(updated.memo, id);

    if (updated.status !== invoice.status) {
      const hash = updated.status === 'REFUNDED'
        ? updates.refundTxHash
        : updated.status === 'PAID' && updates.claimTxHash
          ? updates.claimTxHash
          : updated.status === 'CLAIMABLE'
            ? updates.paymentTxHash
            : updated.status === 'EXPIRED' && updates.claimTxHash
              ? updates.claimTxHash
              : updates.paymentTxHash;
      const detail = updated.status === 'EXPIRED' && updates.claimableReclaimedAt
        ? 'Payer reclaimed the claimable balance'
        : undefined;
      this.appendStatusEvent(id, statusEventFor(updated.status), hash, new Date(), detail);
    }
    invoiceEvents.publishChange(invoice, updated);

    logger.debug('Invoice updated', { invoiceId: id });
    return updated;
  }

  // Mark as paid
  markAsPaid(
    id: string,
    txHash: string,
    payerPublicKey: string,
    meta?: { ledger?: number; paidAt?: Date },
    outboxEvents?: WebhookOutboxInsert[],
  ): Invoice | undefined {
    const existing = this.invoices.get(id);
    if (!existing) {
      return undefined;
    }

    // Once an invoice is paid (or refunded), later payments must not replace the
    // first transaction hash, payer, ledger, or paid timestamp.
    if (existing.status === 'PAID' || existing.status === 'REFUNDED') {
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
      if (outboxEvents) {
        for (const event of outboxEvents) this.insertOutboxRow(event);
      }
    }

    return invoice;
  }

  recordPayment(
    id: string,
    payment: Invoice['payments'][number] | { txHash: string; amount: string | number | bigint; payerPublicKey: string; ledger: number; paidAt: Date },
    receivedAmount: string | number | bigint,
    paid: boolean,
    outboxEvents?: WebhookOutboxInsert[],
  ): Invoice | undefined {
    const existing = this.invoices.get(id);
    if (!existing) return undefined;
    if (existing.status === 'PAID' || existing.status === 'REFUNDED') return existing;

    const normalizedPayment = {
      ...payment,
      amount: normalizeStroops(payment.amount),
      paidAt: new Date(payment.paidAt),
    };
    const updated = this.updateInvoice(id, {
      payments: [...existing.payments, normalizedPayment],
      receivedAmount: normalizeStroops(receivedAmount),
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
    if (updated) {
      this.invoicesByTxHash.set(payment.txHash, id);
      if (outboxEvents) {
        for (const event of outboxEvents) this.insertOutboxRow(event);
      }
    }
    return updated;
  }

  recordClaimable(
    id: string,
    paymentTxHash: string,
    balanceId: string,
    payerPublicKey: string,
    ledger: number,
    reclaimAt: Date,
    createdAt: Date,
  ): Invoice | undefined {
    const invoice = this.invoices.get(id);
    if (!invoice || invoice.status !== 'PENDING') return undefined;
    const updated = this.updateInvoice(id, {
      status: 'CLAIMABLE',
      paymentTxHash,
      payerPublicKey,
      ledger,
      paidAt: createdAt,
      claimableBalanceId: balanceId,
      claimableReclaimAt: reclaimAt,
    });
    if (updated) this.invoicesByTxHash.set(paymentTxHash, id);
    return updated;
  }

  markClaimed(
    id: string,
    balanceId: string,
    txHash: string,
    ledger: number,
    claimedAt: Date,
  ): Invoice | undefined {
    const invoice = this.invoices.get(id);
    if (!invoice || invoice.status !== 'CLAIMABLE' || invoice.claimableBalanceId !== balanceId) {
      return undefined;
    }
    const updated = this.updateInvoice(id, {
      status: 'PAID',
      claimTxHash: txHash,
      ledger,
      paidAt: claimedAt,
    });
    if (updated) this.invoicesByTxHash.set(txHash, id);
    return updated;
  }

  markClaimableReclaimed(
    id: string,
    balanceId: string,
    txHash: string,
    reclaimedAt: Date,
  ): Invoice | undefined {
    const invoice = this.invoices.get(id);
    if (
      !invoice ||
      invoice.status !== 'CLAIMABLE' ||
      invoice.claimableBalanceId !== balanceId ||
      !invoice.claimableReclaimAt ||
      reclaimedAt < invoice.claimableReclaimAt
    ) {
      return undefined;
    }
    const updated = this.updateInvoice(id, {
      status: 'EXPIRED',
      claimTxHash: txHash,
      claimableReclaimedAt: reclaimedAt,
    });
    if (updated) this.invoicesByTxHash.set(txHash, id);
    return updated;
  }

  markAsRefunded(
    id: string,
    refundTxHash: string,
    meta?: { ledger?: number; refundedAt?: Date },
    outboxEvents?: WebhookOutboxInsert[],
  ): Invoice | undefined {
    const existing = this.invoices.get(id);
    if (!existing) return undefined;
    // A settled refund is final; keep the first refund transaction and time.
    if (existing.status === 'REFUNDED') return existing;
    const refundedAt = meta?.refundedAt ?? new Date();
    const refunds = existing.refunds ?? [];
    const already = refunds.find((item) => item.txHash === refundTxHash);
    const refundedAmount = normalizeStroops(existing.amount);
    const invoice = this.updateInvoice(id, {
      status: 'REFUNDED',
      refundTxHash,
      refundedAt,
      refundLedger: meta?.ledger,
      refundedAmount,
      refunds: already ? refunds : [...refunds, {
        txHash: refundTxHash,
        paymentTxHash: existing.paymentTxHash ?? '',
        amount: refundedAmount,
        ledger: meta?.ledger ?? existing.ledger ?? 0,
        refundedAt,
      }],
    });
    if (invoice) {
      this.invoicesByTxHash.set(refundTxHash, id);
      if (outboxEvents) {
        for (const event of outboxEvents) this.insertOutboxRow(event);
      }
    }
    return invoice;
  }

  /**
   * Record one refund against a payment. Idempotent per transaction hash and
   * atomic: concurrent calls cannot push the refunded total past the payment
   * or the invoice amount.
   */
  recordRefund(
    id: string,
    refund: InvoiceRefundInput,
  ): Invoice | undefined {
    const invoice = this.invoices.get(id);
    if (!invoice) return undefined;
    const amount = normalizeStroops(refund.amount);
    const refundedAt = new Date(refund.refundedAt);

    const recorded = (invoice.refunds ?? []).find((item) => item.txHash === refund.txHash);
    if (recorded) {
      return recorded.paymentTxHash === refund.paymentTxHash && recorded.amount === amount
        ? invoice
        : undefined;
    }
    if (this.invoicesByTxHash.has(refund.txHash)) return undefined;
    if (invoice.status !== 'PAID' && invoice.status !== 'PARTIALLY_REFUNDED') return undefined;

    const payment = (invoice.payments ?? []).find((item) => item.txHash === refund.paymentTxHash);
    const paymentAmount = payment?.amount ??
      (invoice.paymentTxHash === refund.paymentTxHash ? normalizeStroops(invoice.amount) : undefined);
    if (paymentAmount === undefined || amount <= 0n) return undefined;

    const alreadyRefundedForPayment = (invoice.refunds ?? [])
      .filter((item) => item.paymentTxHash === refund.paymentTxHash)
      .reduce((sum, item) => sum + item.amount, 0n);
    if (amount > paymentAmount - alreadyRefundedForPayment) return undefined;

    const invoiceAmount = normalizeStroops(invoice.amount);
    const nextRefundedAmount = normalizeStroops(invoice.refundedAmount ?? 0n) + amount;
    if (nextRefundedAmount > invoiceAmount) return undefined;
    const refunds = [...(invoice.refunds ?? []), { ...refund, amount, refundedAt }];
    const updated = this.updateInvoice(id, {
      refunds,
      refundedAmount: nextRefundedAmount,
      refundTxHash: refund.txHash,
      refundLedger: refund.ledger,
      refundedAt,
      status: nextRefundedAmount === invoiceAmount ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
    });
    if (updated) {
      this.invoicesByTxHash.set(refund.txHash, id);
    }
    return updated;
  }

  /**
   * Move one invoice from PENDING to EXPIRED if, and only if, it is still
   * pending and past due. Read routes call this for the invoices they return
   * instead of sweeping the whole store on every request.
   */
  expireInvoice(id: string, now: Date = new Date()): Invoice | undefined {
    const invoice = this.invoices.get(id);
    if (!invoice || invoice.status !== 'PENDING' || !(invoice.expiresAt < now)) {
      return invoice;
    }
    return this.updateInvoice(id, { status: 'EXPIRED' });
  }

  // ── Webhook outbox ─────────────────────────────────────────────────
  enqueueWebhookDeliveries(rows: WebhookOutboxInsert[]): WebhookOutboxRow[] {
    return rows.map((row) => this.insertOutboxRow(row));
  }

  listWebhookDeliveries(
    sellerPublicKey: string,
    filter: { status?: string; invoiceId?: string; destinationId?: string; limit?: number } = {},
  ): WebhookOutboxRow[] {
    let rows = [...this.webhookOutbox.values()].filter(
      (row) => row.sellerPublicKey === sellerPublicKey,
    );
    if (filter.status) rows = rows.filter((row) => row.status === filter.status);
    if (filter.invoiceId) rows = rows.filter((row) => row.invoiceId === filter.invoiceId);
    if (filter.destinationId) {
      rows = rows.filter((row) => row.destinationId === filter.destinationId);
    }
    rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    if (filter.limit && filter.limit > 0) rows = rows.slice(0, filter.limit);
    return rows.map((row) => this.cloneOutboxRow(row));
  }

  getWebhookDeliveryById(id: string): WebhookOutboxRow | undefined {
    const row = this.webhookOutbox.get(id);
    return row ? this.cloneOutboxRow(row) : undefined;
  }

  claimDueWebhookDeliveries(
    owner: string,
    limit: number,
    leaseMs: number,
  ): WebhookOutboxRow[] {
    const now = Date.now();
    const all = [...this.webhookOutbox.values()];
    const keyFor = (row: WebhookOutboxRow) =>
      `${row.destinationId ?? 'global'}:${row.invoiceId ?? `event:${row.eventId}`}`;
    const isEarlierBlocking = (candidate: WebhookOutboxRow, row: WebhookOutboxRow) => {
      if (!row.invoiceId) return false;
      if (keyFor(candidate) !== keyFor(row)) return false;
      if (candidate.status !== 'pending' && candidate.status !== 'leased') return false;
      if (candidate.id === row.id) return false;
      const cTime = candidate.createdAt.getTime();
      const rTime = row.createdAt.getTime();
      return cTime < rTime || (cTime === rTime && candidate.id < row.id);
    };

    const due = all
      .filter((row) => {
        if (row.status === 'pending') {
          return row.nextAttemptAt.getTime() <= now;
        }
        if (row.status === 'leased') {
          return !row.leaseExpiresAt || row.leaseExpiresAt.getTime() <= now;
        }
        return false;
      })
      .filter((row) => !all.some((other) => isEarlierBlocking(other, row)))
      .sort((a, b) => {
        const diff = a.createdAt.getTime() - b.createdAt.getTime();
        return diff !== 0 ? diff : a.id.localeCompare(b.id);
      })
      .slice(0, Math.max(0, limit));

    const claimed: WebhookOutboxRow[] = [];
    for (const row of due) {
      const stored = this.webhookOutbox.get(row.id)!;
      stored.status = 'leased';
      stored.leaseOwner = owner;
      stored.leaseExpiresAt = new Date(now + leaseMs);
      stored.attempts = stored.attempts + 1;
      claimed.push(this.cloneOutboxRow(stored));
    }
    return claimed;
  }

  completeWebhookDelivery(
    id: string,
    owner: string,
    result: {
      status: 'pending' | 'delivered' | 'dead_letter';
      nextAttemptAt?: Date;
      lastError?: string;
      deliveredAt?: Date;
      deadLetteredAt?: Date;
    },
  ): WebhookOutboxRow | undefined {
    const row = this.webhookOutbox.get(id);
    if (!row) return undefined;
    if (row.leaseOwner && row.leaseOwner !== owner) return undefined;
    row.status = result.status;
    row.leaseOwner = undefined;
    row.leaseExpiresAt = undefined;
    if (result.nextAttemptAt) row.nextAttemptAt = new Date(result.nextAttemptAt);
    row.lastError = result.lastError;
    row.deliveredAt = result.deliveredAt ? new Date(result.deliveredAt) : row.deliveredAt;
    row.deadLetteredAt = result.deadLetteredAt
      ? new Date(result.deadLetteredAt)
      : row.deadLetteredAt;
    return this.cloneOutboxRow(row);
  }

  recordWebhookAttempt(log: WebhookAttemptLog): WebhookAttemptLog {
    const stored: WebhookAttemptLog = { ...log, attemptedAt: new Date(log.attemptedAt) };
    const logs = this.webhookAttempts.get(log.deliveryId) ?? [];
    logs.push(stored);
    if (logs.length > MAX_WEBHOOK_ATTEMPTS_PER_DELIVERY) {
      logs.splice(0, logs.length - MAX_WEBHOOK_ATTEMPTS_PER_DELIVERY);
    }
    this.webhookAttempts.set(log.deliveryId, logs);
    return { ...stored };
  }

  listWebhookAttempts(deliveryId: string): WebhookAttemptLog[] {
    return (this.webhookAttempts.get(deliveryId) ?? [])
      .map((log) => ({ ...log, attemptedAt: new Date(log.attemptedAt) }))
      .sort((a, b) => a.attemptNumber - b.attemptNumber);
  }

  replayWebhookDelivery(
    id: string,
    sellerPublicKey: string,
  ): WebhookOutboxRow | undefined {
    const row = this.webhookOutbox.get(id);
    if (!row || row.sellerPublicKey !== sellerPublicKey) return undefined;
    if (row.status === 'pending' || row.status === 'leased') return undefined;
    row.status = 'pending';
    row.attempts = 0;
    row.leaseOwner = undefined;
    row.leaseExpiresAt = undefined;
    row.lastError = undefined;
    row.deliveredAt = undefined;
    row.deadLetteredAt = undefined;
    row.nextAttemptAt = new Date();
    return this.cloneOutboxRow(row);
  }

  // ── Webhook destinations ──────────────────────────────────────────
  createWebhookDestination(destination: WebhookDestination): WebhookDestination {
    const stored = this.cloneDestination(destination);
    this.webhookDestinations.set(stored.id, stored);
    return this.cloneDestination(stored);
  }

  getWebhookDestinationById(id: string): WebhookDestination | undefined {
    const destination = this.webhookDestinations.get(id);
    return destination ? this.cloneDestination(destination) : undefined;
  }

  listWebhookDestinations(sellerPublicKey: string): WebhookDestination[] {
    return [...this.webhookDestinations.values()]
      .filter((destination) => destination.sellerPublicKey === sellerPublicKey)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((destination) => this.cloneDestination(destination));
  }

  updateWebhookDestination(
    id: string,
    sellerPublicKey: string,
    updates: Partial<WebhookDestination>,
  ): WebhookDestination | undefined {
    const existing = this.webhookDestinations.get(id);
    if (!existing || existing.sellerPublicKey !== sellerPublicKey) return undefined;
    const updated = this.cloneDestination({ ...existing, ...updates, updatedAt: new Date() });
    this.webhookDestinations.set(id, updated);
    return this.cloneDestination(updated);
  }

  deleteWebhookDestination(id: string, sellerPublicKey: string): boolean {
    const existing = this.webhookDestinations.get(id);
    if (!existing || existing.sellerPublicKey !== sellerPublicKey) return false;
    this.webhookDestinations.delete(id);
    return true;
  }

  markUncollectible(id: string): Invoice | undefined {
    const invoice = this.invoices.get(id);
    if (!invoice || invoice.status !== 'PENDING') return invoice;
    return this.updateInvoice(id, { status: 'UNCOLLECTIBLE' });
  }

  /** Invoices still PENDING (used by the payment monitor and expiry sweeps). */
  getPendingInvoices(): Invoice[] {
    return this.getAllInvoices({ status: 'PENDING' });
  }

  // Get all invoices
  getAllInvoices(filter?: { status?: string }): Invoice[] {
    let invoices = Array.from(this.invoices.values());

    if (filter?.status) {
      invoices = invoices.filter(inv => inv.status === filter.status);
    }

    return invoices.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  /** Invoices this account paid, newest payment first, one page of them. */
  getInvoicesByPayer(
    payerPublicKey: string,
    pagination: { limit: number; offset: number },
  ): { invoices: Invoice[]; total: number } {
    const matched = Array.from(this.invoices.values())
      .filter((invoice) => invoicePaidBy(invoice, payerPublicKey))
      .sort((a, b) => receiptSortTime(b) - receiptSortTime(a) || (a.id < b.id ? 1 : -1));
    return {
      invoices: matched.slice(pagination.offset, pagination.offset + pagination.limit),
      total: matched.length,
    };
  }

  // Get stats
  getStats(sellerPublicKey: string): any {
    const now = new Date();
    const invoices = Array.from(this.invoices.values()).filter(
      inv => inv.sellerPublicKey === sellerPublicKey
    );

    const isEffectivePending = (inv: Invoice) =>
      inv.status === 'PENDING' && (!inv.expiresAt || inv.expiresAt > now);
    const isEffectiveExpired = (inv: Invoice) =>
      inv.status === 'EXPIRED' ||
      (inv.status === 'PENDING' && Boolean(inv.expiresAt) && inv.expiresAt <= now);

    return {
      total_invoices: invoices.length,
      paid_invoices: invoices.filter(inv => inv.status === 'PAID').length,
      pending_invoices: invoices.filter(isEffectivePending).length,
      expired_invoices: invoices.filter(isEffectiveExpired).length,
      uncollectible_invoices: invoices.filter(inv => inv.status === 'UNCOLLECTIBLE').length,
      total_revenue: Number(
        invoices
          .filter(inv => inv.status === 'PAID')
          .reduce((sum, inv) => sum + inv.amount, 0n),
      ) / 10_000_000,
      asset_code: 'XLM',
    };
  }

  // Mark expired invoices
  markExpiredInvoices(now = new Date()): number {
    let count = 0;

    this.invoices.forEach((invoice) => {
      if (invoice.status === 'PENDING' && invoice.expiresAt < now) {
        invoice.status = 'EXPIRED';
        this.appendStatusEvent(invoice.id, 'EXPIRED');
        invoiceEvents.publish('expired', invoice);
        count++;
      }
    });

    if (count > 0) {
      logger.info('Marked invoices as expired', { count });
    }

    return count;
  }

  // Clear all data (for testing)
  clear() {
    this.invoices.clear();
    this.invoicesByMemo.clear();
    this.invoicesByTxHash.clear();
    this.statusHistory.clear();
    this.unmatchedPayments.clear();
    this.unmatchedPaymentsByHash.clear();
    logger.debug('Memory storage cleared');
    this.webhookOutbox.clear();
    this.webhookAttempts.clear();
    this.webhookDestinations.clear();
  }

  // Get size
  size(): number {
    return this.invoices.size;
  }
}

export default new MemoryStorage();
