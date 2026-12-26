/**
 * Storage factory - Returns Postgres or memory storage based on DATABASE_URL
 */
import memoryStorage from './memory-storage';
import type { StatusEvent, StatusEventStatus, UnmatchedPayment } from './memory-storage';
import postgresStorage from './postgres-storage';
import { pool } from '../config/database';
import { getConfig } from '../config/env';
import logger from '../utils/log';
import { instrumentStore } from '../utils/metrics';

export interface InvoiceStore {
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
    meta?: { ledger?: number; refundedAt?: Date }
  ): Promise<any> | any;
  recordPayment(
    invoiceId: string,
    payment: {
      txHash: string;
      amount: string;
      payerPublicKey: string;
      ledger: number;
      paidAt: Date;
    },
    receivedAmount: string,
    paid: boolean,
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
  expireInvoice(id: string): Promise<any> | any;
  /**
   * Append one lifecycle event. Optional: a backend without an append-only
   * history table simply does not implement it.
   */
  appendStatusEvent?(
    invoiceId: string,
    status: StatusEventStatus,
    txHash?: string,
    at?: Date,
    detail?: string
  ): Promise<StatusEvent | undefined> | StatusEvent | undefined;
  /** All events for an invoice, oldest first. */
  getStatusHistory?(invoiceId: string): Promise<StatusEvent[]> | StatusEvent[];
}

let storageInstance: InvoiceStore | null = null;

/**
 * Get the appropriate storage implementation
 * - With DATABASE_URL set: use Postgres and fail hard if connection fails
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
      logger.info('Postgres connection established');
      // Every store call is timed in one place (quittance_store_operation_duration_seconds).
      storageInstance = instrumentStore(postgresStorage as InvoiceStore);
      return storageInstance;
    } catch (error: any) {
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
