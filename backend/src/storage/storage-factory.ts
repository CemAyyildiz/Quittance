/**
 * Storage factory - Returns Postgres or memory storage based on DATABASE_URL
 */
import memoryStorage from './memory-storage';
import type {
  AnchorMismatchFinding,
  StatusEvent,
  StatusEventStatus,
} from './memory-storage';
import postgresStorage from './postgres-storage';
import { pool } from '../config/database';
import { getConfig } from '../config/env';
import logger from '../utils/log';
import { instrumentStore } from '../utils/metrics';

export interface InvoiceStore {
  createInvoice(data: Record<string, unknown>): Promise<any> | any;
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
  getStats(sellerPublicKey: string): Promise<any> | any;
  markExpiredInvoices(): Promise<number> | number;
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
  /** Last contract-event ledger applied for `contractId` (`event_cursors`). */
  getEventCursor(contractId: string): Promise<number | undefined> | number | undefined;
  /** Persist the cursor for `contractId`; it never moves backward. */
  setEventCursor(contractId: string, lastLedger: number): Promise<number | void> | number | void;
  /** Record an anchor mismatch finding; idempotent per tx/invoice/digest. */
  recordAnchorMismatch(
    finding: AnchorMismatchFinding,
  ): Promise<AnchorMismatchFinding | void> | AnchorMismatchFinding | void;
  /** Recorded anchor mismatch findings, newest last. */
  getAnchorMismatchFindings(filter?: {
    invoiceId?: string;
  }): Promise<AnchorMismatchFinding[]> | AnchorMismatchFinding[];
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
