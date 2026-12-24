/**
 * The app's email outbox (issue #1261): Postgres-backed when DATABASE_URL is
 * set, in memory otherwise, sending through SMTP_* via nodemailer.
 */

import { pool } from '../config/database';
import { getConfig } from '../config/env';
import { getStorage } from '../storage/storage-factory';
import { EmailOutbox } from './email-outbox';
import { SmtpTransport } from './email-transport';
import { MemoryOutboxStore, PostgresOutboxStore } from './outbox-store';

let instance: EmailOutbox | null = null;

export function getEmailOutbox(): EmailOutbox {
  if (!instance) {
    instance = new EmailOutbox({
      store: getConfig().databaseUrl ? new PostgresOutboxStore(pool) : new MemoryOutboxStore(),
      transport: new SmtpTransport(),
      loadInvoice: async (id) => (await getStorage()).getInvoiceById(id),
      recordSent: async (invoiceId, template, at) => {
        const storage = await getStorage();
        await storage.appendStatusEvent?.(invoiceId, 'EMAIL_SENT', undefined, at, template);
      },
    });
  }
  return instance;
}

/** Replace the outbox (tests). */
export function setEmailOutbox(outbox: EmailOutbox | null): void {
  instance = outbox;
}

export * from './email-outbox';
export * from './email-templates';
export * from './outbox-store';
export * from './email-transport';
export { verifyUnsubscribeToken, createUnsubscribeToken, buildUnsubscribeUrl } from './unsubscribe';
