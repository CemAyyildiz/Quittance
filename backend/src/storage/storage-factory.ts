/**
 * Storage factory - Returns Postgres or memory storage based on DATABASE_URL
 */
import memoryStorage from './memory-storage';
import type { Invoice, StatusEvent, StatusEventStatus } from './memory-storage';
import postgresStorage, { assertSchemaVersion } from './postgres-storage';
import type { StatusEvent, StatusEventStatus, UnmatchedPayment } from './memory-storage';
import postgresStorage from './postgres-storage';
import { pool } from '../config/database';
import { getConfig } from '../config/env';
import logger from '../utils/log';
import { instrumentStore } from '../utils/metrics';
import type {
  WebhookAttemptLog,
  WebhookDestination,
  WebhookOutboxInsert,
  WebhookOutboxRow,
} from '../services/webhook-types';

export interface InvoiceStore {
  createInvoice(data: Partial<Invoice>): Promise<Invoice> | Invoice;
  getInvoiceById(id: string): Promise<Invoice | undefined> | Invoice | undefined;
  getInvoiceByMemo(memo: string): Promise<Invoice | undefined> | Invoice | undefined;
  getInvoiceByTxHash(txHash: string): Promise<Invoice | undefined> | Invoice | undefined;
  updateInvoice(id: string, updates: Partial<Invoice>): Promise<Invoice | undefined> | Invoice | undefined;
  recordUnmatchedPayment?(data: Omit<UnmatchedPayment, 'id' | 'status' | 'createdAt'>): Promise<UnmatchedPayment> | UnmatchedPayment;
  listUnmatchedPayments?(sellerPublicKey: string, limit?: number, offset?: number, invoiceId?: string): Promise<UnmatchedPayment[]> | UnmatchedPayment[];
  countUnmatchedPayments?(sellerPublicKey: string, invoiceId?: string): Promise<{ total: number; open: number }> | { total: number; open: number };
  getUnmatchedPayment?(id: string, sellerPublicKey: string): Promise<UnmatchedPayment | undefined> | UnmatchedPayment | undefined;
  resolveUnmatchedPayment?(id: string, sellerPublicKey: string, resolution: { status: 'refunded' | 'dismissed' | 'applied'; note?: string; refundTxHash?: string }): Promise<UnmatchedPayment | undefined> | UnmatchedPayment | undefined;
  applyUnmatchedPayment?(id: string, sellerPublicKey: string): Promise<{ invoice: any; unmatchedPayment: UnmatchedPayment } | undefined> | { invoice: any; unmatchedPayment: UnmatchedPayment } | undefined;
  createInvoice(data: Record<string, unknown>): Promise<any> | any;
  /**
   * Insert every row or none (#1266): one transaction on Postgres, a
   * synchronous insert with rollback in memory. Returns the created
   * invoices in input order.
   */
  createInvoicesBatch?(data: Record<string, unknown>[]): Promise<any[]> | any[];
  getInvoiceById(id: string): Promise<any> | any;
  getInvoiceByMemo(memo: string): Promise<any> | any;
  getInvoiceByTxHash(txHash: string): Promise<any> | any;
  updateInvoice(id: string, updates: Record<string, unknown>): Promise<any> | any;
  markAsPaid(
    id: string,
    txHash: string,
    payerPublicKey: string,
    meta?: { ledger?: number; paidAt?: Date }
  ): Promise<Invoice | undefined> | Invoice | undefined;
  markAsRefunded(
    id: string,
    refundTxHash: string,
    meta?: { ledger?: number; refundedAt?: Date }
  ): Promise<Invoice | undefined> | Invoice | undefined;
    meta?: { ledger?: number; paidAt?: Date },
    outboxEvents?: WebhookOutboxInsert[],
  ): Promise<any> | any;
  recordClaimable(
    id: string,
    paymentTxHash: string,
    balanceId: string,
    payerPublicKey: string,
    ledger: number,
    reclaimAt: Date,
    createdAt: Date,
  ): Promise<any> | any;
  markClaimed(
    id: string,
    balanceId: string,
    txHash: string,
    ledger: number,
    claimedAt: Date,
  ): Promise<any> | any;
  markClaimableReclaimed(
    id: string,
    balanceId: string,
    txHash: string,
    reclaimedAt: Date,
  ): Promise<any> | any;
  markAsRefunded(
    id: string,
    refundTxHash: string,
    meta?: { ledger?: number; refundedAt?: Date },
    outboxEvents?: WebhookOutboxInsert[],
  ): Promise<any> | any;
  recordPayment(
    invoiceId: string,
    payment: Invoice['payments'][number],
    receivedAmount: bigint | string | number,
    paid: boolean,
  ): Promise<Invoice | undefined> | Invoice | undefined;
  getAllInvoices(filter?: { status?: string }): Promise<Invoice[]> | Invoice[];
  getPendingInvoices(): Promise<Invoice[]> | Invoice[];
  importInvoices(invoices: Invoice[]): Promise<void> | void;
    outboxEvents?: WebhookOutboxInsert[],
  ): Promise<any> | any;
  getAllInvoices(filter?: { status?: string }): Promise<any[]> | any[];
  /**
   * Invoices this account paid, matching `payerPublicKey` and every entry of
   * `payments`. Results are newest first and already sliced for pagination.
   */
  getInvoicesByPayer(
    payerPublicKey: string,
    pagination: { limit: number; offset: number },
  ):
    | Promise<{ invoices: any[]; total: number }>
    | { invoices: any[]; total: number };
  getStats(sellerPublicKey: string): Promise<any> | any;
  markExpiredInvoices(expiredBefore?: Date): Promise<number> | number;
  /** Expire one invoice if it is still pending and past due; returns it either way. */
  expireInvoice(id: string): Promise<Invoice | undefined> | Invoice | undefined;
  appendStatusEvent(
    invoiceId: string,
    status: StatusEventStatus,
    txHash?: string,
    at?: Date,
    detail?: string
  ): Promise<StatusEvent | undefined> | StatusEvent | undefined;
  /** All events for an invoice, oldest first. */
  getStatusHistory(invoiceId: string): Promise<StatusEvent[]> | StatusEvent[];
  getStatusHistory?(invoiceId: string): Promise<StatusEvent[]> | StatusEvent[];

  // ── Webhook outbox (issue #1257) ───────────────────────────────────
  enqueueWebhookDeliveries?(
    rows: WebhookOutboxInsert[],
  ): Promise<WebhookOutboxRow[]> | WebhookOutboxRow[];
  listWebhookDeliveries?(
    sellerPublicKey: string,
    filter?: { status?: string; invoiceId?: string; destinationId?: string; limit?: number },
  ): Promise<WebhookOutboxRow[]> | WebhookOutboxRow[];
  getWebhookDeliveryById?(
    id: string,
  ): Promise<WebhookOutboxRow | undefined> | WebhookOutboxRow | undefined;
  claimDueWebhookDeliveries?(
    owner: string,
    limit: number,
    leaseMs: number,
  ): Promise<WebhookOutboxRow[]> | WebhookOutboxRow[];
  completeWebhookDelivery?(
    id: string,
    owner: string,
    result: {
      status: 'pending' | 'delivered' | 'dead_letter';
      nextAttemptAt?: Date;
      lastError?: string;
      deliveredAt?: Date;
      deadLetteredAt?: Date;
    },
  ): Promise<WebhookOutboxRow | undefined> | WebhookOutboxRow | undefined;
  recordWebhookAttempt?(
    log: WebhookAttemptLog,
  ): Promise<WebhookAttemptLog> | WebhookAttemptLog;
  listWebhookAttempts?(
    deliveryId: string,
  ): Promise<WebhookAttemptLog[]> | WebhookAttemptLog[];
  replayWebhookDelivery?(
    id: string,
    sellerPublicKey: string,
  ): Promise<WebhookOutboxRow | undefined> | WebhookOutboxRow | undefined;

  // ── Webhook destinations (issue #1258) ────────────────────────────
  createWebhookDestination?(
    destination: WebhookDestination,
  ): Promise<WebhookDestination> | WebhookDestination;
  getWebhookDestinationById?(
    id: string,
  ): Promise<WebhookDestination | undefined> | WebhookDestination | undefined;
  listWebhookDestinations?(
    sellerPublicKey: string,
  ): Promise<WebhookDestination[]> | WebhookDestination[];
  updateWebhookDestination?(
    id: string,
    sellerPublicKey: string,
    updates: Partial<WebhookDestination>,
  ): Promise<WebhookDestination | undefined> | WebhookDestination | undefined;
  deleteWebhookDestination?(
    id: string,
    sellerPublicKey: string,
  ): Promise<boolean> | boolean;
}

let storageInstance: InvoiceStore | null = null;

/**
 * Get the appropriate storage implementation
 * - With DATABASE_URL set: use Postgres and fail hard if connection or schema is wrong
 * - Without DATABASE_URL: use memory storage
 */
export async function getStorage(): Promise<InvoiceStore> {
  if (storageInstance) {
    return storageInstance;
  }

  const databaseUrl = getConfig().databaseUrl;

  if (databaseUrl) {
    // DATABASE_URL is set - must use Postgres and fail if unavailable
    try {
      // Test the connection
      await pool.query('SELECT 1');
      await assertSchemaVersion(pool);
      logger.info('Postgres connection established');
      // Every store call is timed in one place (quittance_store_operation_duration_seconds).
      storageInstance = instrumentStore(postgresStorage as InvoiceStore);
      return storageInstance;
    } catch (error: any) {
      if (typeof error?.message === 'string' && error.message.includes('Database schema is not migrated')) {
        logger.error(error.message);
        throw error;
      }
      logger.error('DATABASE_URL is set but the database is unavailable', { err: error });
      throw new Error(
        `DATABASE_URL is set but database connection failed: ${error.message}`
      );
    }
  } else {
    // No DATABASE_URL - use memory storage
    logger.info('Using in-memory storage (DATABASE_URL not set)');
    storageInstance = instrumentStore(memoryStorage as InvoiceStore);
    return storageInstance;
  }
}

/**
 * Reset storage instance (for testing)
 */
export function resetStorage() {
  storageInstance = null;
}
