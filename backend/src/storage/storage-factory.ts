/**
 * Storage factory - Returns Postgres or memory storage based on DATABASE_URL
 */
import memoryStorage from './memory-storage';
import type { Invoice, StatusEvent, StatusEventStatus } from './memory-storage';
import postgresStorage, { assertSchemaVersion } from './postgres-storage';
import { pool } from '../config/database';
import { getConfig } from '../config/env';
import logger from '../utils/log';
import { instrumentStore } from '../utils/metrics';

export interface InvoiceStore {
  createInvoice(data: Partial<Invoice>): Promise<Invoice> | Invoice;
  getInvoiceById(id: string): Promise<Invoice | undefined> | Invoice | undefined;
  getInvoiceByMemo(memo: string): Promise<Invoice | undefined> | Invoice | undefined;
  getInvoiceByTxHash(txHash: string): Promise<Invoice | undefined> | Invoice | undefined;
  updateInvoice(id: string, updates: Partial<Invoice>): Promise<Invoice | undefined> | Invoice | undefined;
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
  recordPayment(
    invoiceId: string,
    payment: Invoice['payments'][number],
    receivedAmount: bigint | string | number,
    paid: boolean,
  ): Promise<Invoice | undefined> | Invoice | undefined;
  getAllInvoices(filter?: { status?: string }): Promise<Invoice[]> | Invoice[];
  getPendingInvoices(): Promise<Invoice[]> | Invoice[];
  importInvoices(invoices: Invoice[]): Promise<void> | void;
  getStats(sellerPublicKey: string): Promise<any> | any;
  markExpiredInvoices(): Promise<number> | number;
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
