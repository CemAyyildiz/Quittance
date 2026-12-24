/**
 * outbox-store.ts
 *
 * Persistence for the email outbox (issue #1261): messages, the suppression
 * list and seller email preferences. An in-memory store for the MVP and tests,
 * and a Postgres store (tables created on first use) that survives restarts
 * and lets several API instances share one queue.
 *
 * Dedupe: at most one *live* (queued, sending or sent) message per dedupe key.
 * A failed or cancelled message does not block a new one with the same key.
 *
 * Claiming: a due message is leased (status `sending`, `leaseUntil`) before it
 * is sent, so two workers never send the same row; a lease that expires (the
 * process died mid-send) makes the row claimable again.
 */

import { randomUUID } from 'crypto';
import type { Pool } from 'pg';
import type { EmailTemplate } from './email-templates';

export type OutboxStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'cancelled';
export type OutboxAudience = 'customer' | 'seller';
export type OutboxTrigger = 'manual' | 'automatic';

export const LIVE_STATUSES: readonly OutboxStatus[] = ['queued', 'sending', 'sent'];

export interface OutboxMessage {
  id: string;
  dedupeKey: string;
  invoiceId: string;
  sellerPublicKey: string;
  template: EmailTemplate;
  audience: OutboxAudience;
  /** Normalized (trimmed, lower-case) address. */
  recipient: string;
  contentVersion: string;
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
  status: OutboxStatus;
  trigger: OutboxTrigger;
  attempts: number;
  /** Earliest send time (reminders are scheduled ahead). */
  notBefore: Date;
  nextAttemptAt: Date;
  leaseUntil?: Date;
  lastError?: string;
  cancelReason?: string;
  createdAt: Date;
  updatedAt: Date;
  sentAt?: Date;
}

export type NewOutboxMessage = Omit<
  OutboxMessage,
  'id' | 'status' | 'attempts' | 'nextAttemptAt' | 'createdAt' | 'updatedAt' | 'leaseUntil' | 'lastError' | 'cancelReason' | 'sentAt'
>;

export interface EmailPreferences {
  /** Email the customer a receipt when the invoice is paid. */
  receiptOnPaid: boolean;
  /** Email the seller when one of their invoices is paid. */
  notifySellerOnPaid: boolean;
}

export const DEFAULT_EMAIL_PREFERENCES: EmailPreferences = {
  receiptOnPaid: false,
  notifySellerOnPaid: true,
};

export type OutboxPatch = Partial<
  Pick<OutboxMessage, 'status' | 'attempts' | 'nextAttemptAt' | 'leaseUntil' | 'lastError' | 'cancelReason' | 'sentAt'>
>;

export interface OutboxStore {
  /** Insert unless a live message has the same dedupe key; returns the live one either way. */
  insertIfAbsent(message: NewOutboxMessage, now: Date): Promise<{ message: OutboxMessage; inserted: boolean }>;
  get(id: string): Promise<OutboxMessage | undefined>;
  /** Lease up to `limit` due messages (queued and due, or sending with an expired lease). */
  claimDue(now: Date, leaseMs: number, limit: number): Promise<OutboxMessage[]>;
  /** Apply a patch if the row is still in `expected` status (or any, if omitted). */
  update(id: string, patch: OutboxPatch, now: Date, expected?: OutboxStatus): Promise<OutboxMessage | undefined>;
  /** Messages inserted since `since` for an invoice or a seller. */
  countCreatedSince(scope: { invoiceId: string } | { sellerPublicKey: string }, since: Date): Promise<number>;
  /** Cancel queued messages of an invoice (optionally only some templates). */
  cancelQueued(
    filter: { invoiceId?: string; templates?: EmailTemplate[]; sellerPublicKey?: string; recipient?: string },
    reason: string,
    now: Date,
  ): Promise<number>;
  listForInvoices(invoiceIds: string[]): Promise<OutboxMessage[]>;
  isSuppressed(sellerPublicKey: string, email: string): Promise<boolean>;
  suppress(sellerPublicKey: string, email: string, reason: string, now: Date): Promise<void>;
  getPreferences(sellerPublicKey: string): Promise<EmailPreferences>;
  setPreferences(sellerPublicKey: string, preferences: EmailPreferences, now: Date): Promise<EmailPreferences>;
}

function isQueuedMatch(
  message: OutboxMessage,
  filter: { invoiceId?: string; templates?: EmailTemplate[]; sellerPublicKey?: string; recipient?: string },
): boolean {
  return (
    message.status === 'queued' &&
    (filter.invoiceId === undefined || message.invoiceId === filter.invoiceId) &&
    (filter.templates === undefined || filter.templates.includes(message.template)) &&
    (filter.sellerPublicKey === undefined || message.sellerPublicKey === filter.sellerPublicKey) &&
    (filter.recipient === undefined || message.recipient === filter.recipient)
  );
}

export class MemoryOutboxStore implements OutboxStore {
  private messages = new Map<string, OutboxMessage>();
  private suppressions = new Map<string, { reason: string; at: Date }>();
  private preferences = new Map<string, EmailPreferences>();

  private copy(message: OutboxMessage): OutboxMessage {
    return { ...message, headers: { ...message.headers } };
  }

  async insertIfAbsent(input: NewOutboxMessage, now: Date) {
    for (const message of this.messages.values()) {
      if (message.dedupeKey === input.dedupeKey && LIVE_STATUSES.includes(message.status)) {
        return { message: this.copy(message), inserted: false };
      }
    }
    const message: OutboxMessage = {
      ...input,
      headers: { ...input.headers },
      id: randomUUID(),
      status: 'queued',
      attempts: 0,
      nextAttemptAt: input.notBefore,
      createdAt: now,
      updatedAt: now,
    };
    this.messages.set(message.id, message);
    return { message: this.copy(message), inserted: true };
  }

  async get(id: string) {
    const message = this.messages.get(id);
    return message ? this.copy(message) : undefined;
  }

  async claimDue(now: Date, leaseMs: number, limit: number) {
    const due = [...this.messages.values()]
      .filter(
        (m) =>
          (m.status === 'queued' && m.nextAttemptAt <= now) ||
          (m.status === 'sending' && m.leaseUntil !== undefined && m.leaseUntil <= now),
      )
      .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime())
      .slice(0, limit);
    for (const message of due) {
      message.status = 'sending';
      message.leaseUntil = new Date(now.getTime() + leaseMs);
      message.updatedAt = now;
    }
    return due.map((m) => this.copy(m));
  }

  async update(id: string, patch: OutboxPatch, now: Date, expected?: OutboxStatus) {
    const message = this.messages.get(id);
    if (!message || (expected && message.status !== expected)) return undefined;
    Object.assign(message, patch, { updatedAt: now });
    return this.copy(message);
  }

  async countCreatedSince(scope: { invoiceId: string } | { sellerPublicKey: string }, since: Date) {
    let count = 0;
    for (const m of this.messages.values()) {
      if (m.createdAt < since) continue;
      if ('invoiceId' in scope ? m.invoiceId === scope.invoiceId : m.sellerPublicKey === scope.sellerPublicKey) {
        count += 1;
      }
    }
    return count;
  }

  async cancelQueued(
    filter: { invoiceId?: string; templates?: EmailTemplate[]; sellerPublicKey?: string; recipient?: string },
    reason: string,
    now: Date,
  ) {
    let count = 0;
    for (const message of this.messages.values()) {
      if (!isQueuedMatch(message, filter)) continue;
      message.status = 'cancelled';
      message.cancelReason = reason;
      message.updatedAt = now;
      count += 1;
    }
    return count;
  }

  async listForInvoices(invoiceIds: string[]) {
    const ids = new Set(invoiceIds);
    return [...this.messages.values()].filter((m) => ids.has(m.invoiceId)).map((m) => this.copy(m));
  }

  async isSuppressed(sellerPublicKey: string, email: string) {
    return this.suppressions.has(`${sellerPublicKey}\n${email}`);
  }

  async suppress(sellerPublicKey: string, email: string, reason: string, now: Date) {
    const key = `${sellerPublicKey}\n${email}`;
    if (!this.suppressions.has(key)) this.suppressions.set(key, { reason, at: now });
  }

  async getPreferences(sellerPublicKey: string) {
    return { ...(this.preferences.get(sellerPublicKey) ?? DEFAULT_EMAIL_PREFERENCES) };
  }

  async setPreferences(sellerPublicKey: string, preferences: EmailPreferences) {
    this.preferences.set(sellerPublicKey, { ...preferences });
    return { ...preferences };
  }

  /** Everything (tests). */
  all(): OutboxMessage[] {
    return [...this.messages.values()].map((m) => this.copy(m));
  }

  clear(): void {
    this.messages.clear();
    this.suppressions.clear();
    this.preferences.clear();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS email_outbox (
  id UUID PRIMARY KEY,
  dedupe_key TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  seller_public_key TEXT NOT NULL,
  template TEXT NOT NULL,
  audience TEXT NOT NULL,
  recipient TEXT NOT NULL,
  content_version TEXT NOT NULL,
  subject TEXT NOT NULL,
  text_body TEXT NOT NULL,
  html_body TEXT NOT NULL,
  headers JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL,
  trigger TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  not_before TIMESTAMPTZ NOT NULL,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  lease_until TIMESTAMPTZ,
  last_error TEXT,
  cancel_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  sent_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS email_outbox_dedupe_live
  ON email_outbox (dedupe_key) WHERE status IN ('queued', 'sending', 'sent');
CREATE INDEX IF NOT EXISTS email_outbox_due
  ON email_outbox (next_attempt_at) WHERE status IN ('queued', 'sending');
CREATE INDEX IF NOT EXISTS email_outbox_invoice ON email_outbox (invoice_id);
CREATE INDEX IF NOT EXISTS email_outbox_seller_created ON email_outbox (seller_public_key, created_at);
CREATE TABLE IF NOT EXISTS email_suppressions (
  seller_public_key TEXT NOT NULL,
  email TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (seller_public_key, email)
);
CREATE TABLE IF NOT EXISTS email_preferences (
  seller_public_key TEXT PRIMARY KEY,
  receipt_on_paid BOOLEAN NOT NULL DEFAULT false,
  notify_seller_on_paid BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL
);
`;

const COLUMN: Record<keyof OutboxPatch, string> = {
  status: 'status',
  attempts: 'attempts',
  nextAttemptAt: 'next_attempt_at',
  leaseUntil: 'lease_until',
  lastError: 'last_error',
  cancelReason: 'cancel_reason',
  sentAt: 'sent_at',
};

export class PostgresOutboxStore implements OutboxStore {
  private ready: Promise<void> | null = null;

  constructor(private readonly pool: Pool) {}

  private ensureSchema(): Promise<void> {
    if (!this.ready) {
      this.ready = this.pool.query(SCHEMA).then(
        () => undefined,
        (error) => {
          this.ready = null;
          throw error;
        },
      );
    }
    return this.ready;
  }

  private map(row: any): OutboxMessage {
    const date = (v: unknown) => (v ? new Date(v as string) : undefined);
    return {
      id: row.id,
      dedupeKey: row.dedupe_key,
      invoiceId: row.invoice_id,
      sellerPublicKey: row.seller_public_key,
      template: row.template,
      audience: row.audience,
      recipient: row.recipient,
      contentVersion: row.content_version,
      subject: row.subject,
      text: row.text_body,
      html: row.html_body,
      headers: row.headers ?? {},
      status: row.status,
      trigger: row.trigger,
      attempts: Number(row.attempts),
      notBefore: new Date(row.not_before),
      nextAttemptAt: new Date(row.next_attempt_at),
      leaseUntil: date(row.lease_until),
      lastError: row.last_error ?? undefined,
      cancelReason: row.cancel_reason ?? undefined,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
      sentAt: date(row.sent_at),
    };
  }

  async insertIfAbsent(input: NewOutboxMessage, now: Date) {
    await this.ensureSchema();
    const inserted = await this.pool.query(
      `INSERT INTO email_outbox (
         id, dedupe_key, invoice_id, seller_public_key, template, audience, recipient,
         content_version, subject, text_body, html_body, headers, status, trigger,
         attempts, not_before, next_attempt_at, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'queued',$13,0,$14,$14,$15,$15)
       ON CONFLICT (dedupe_key) WHERE status IN ('queued', 'sending', 'sent') DO NOTHING
       RETURNING *`,
      [
        randomUUID(),
        input.dedupeKey,
        input.invoiceId,
        input.sellerPublicKey,
        input.template,
        input.audience,
        input.recipient,
        input.contentVersion,
        input.subject,
        input.text,
        input.html,
        JSON.stringify(input.headers),
        input.trigger,
        input.notBefore,
        now,
      ],
    );
    if (inserted.rows[0]) return { message: this.map(inserted.rows[0]), inserted: true };
    const existing = await this.pool.query(
      `SELECT * FROM email_outbox WHERE dedupe_key = $1 AND status IN ('queued', 'sending', 'sent') LIMIT 1`,
      [input.dedupeKey],
    );
    return { message: this.map(existing.rows[0]), inserted: false };
  }

  async get(id: string) {
    await this.ensureSchema();
    const result = await this.pool.query('SELECT * FROM email_outbox WHERE id = $1', [id]);
    return result.rows[0] ? this.map(result.rows[0]) : undefined;
  }

  async claimDue(now: Date, leaseMs: number, limit: number) {
    await this.ensureSchema();
    const result = await this.pool.query(
      `UPDATE email_outbox SET status = 'sending', lease_until = $2, updated_at = $1
       WHERE id IN (
         SELECT id FROM email_outbox
         WHERE (status = 'queued' AND next_attempt_at <= $1)
            OR (status = 'sending' AND lease_until <= $1)
         ORDER BY next_attempt_at
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [now, new Date(now.getTime() + leaseMs), limit],
    );
    return result.rows.map((row) => this.map(row));
  }

  async update(id: string, patch: OutboxPatch, now: Date, expected?: OutboxStatus) {
    await this.ensureSchema();
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, column] of Object.entries(COLUMN) as Array<[keyof OutboxPatch, string]>) {
      if (key in patch) {
        values.push(patch[key] ?? null);
        sets.push(`${column} = $${values.length}`);
      }
    }
    values.push(now);
    sets.push(`updated_at = $${values.length}`);
    values.push(id);
    let sql = `UPDATE email_outbox SET ${sets.join(', ')} WHERE id = $${values.length}`;
    if (expected) {
      values.push(expected);
      sql += ` AND status = $${values.length}`;
    }
    const result = await this.pool.query(`${sql} RETURNING *`, values);
    return result.rows[0] ? this.map(result.rows[0]) : undefined;
  }

  async countCreatedSince(scope: { invoiceId: string } | { sellerPublicKey: string }, since: Date) {
    await this.ensureSchema();
    const [column, value] =
      'invoiceId' in scope ? ['invoice_id', scope.invoiceId] : ['seller_public_key', scope.sellerPublicKey];
    const result = await this.pool.query(
      `SELECT COUNT(*)::int AS n FROM email_outbox WHERE ${column} = $1 AND created_at >= $2`,
      [value, since],
    );
    return Number(result.rows[0].n);
  }

  async cancelQueued(
    filter: { invoiceId?: string; templates?: EmailTemplate[]; sellerPublicKey?: string; recipient?: string },
    reason: string,
    now: Date,
  ) {
    await this.ensureSchema();
    const where = [`status = 'queued'`];
    const values: unknown[] = [reason, now];
    const add = (clause: string, value: unknown) => {
      values.push(value);
      where.push(clause.replace('?', `$${values.length}`));
    };
    if (filter.invoiceId !== undefined) add('invoice_id = ?', filter.invoiceId);
    if (filter.templates !== undefined) add('template = ANY(?)', filter.templates);
    if (filter.sellerPublicKey !== undefined) add('seller_public_key = ?', filter.sellerPublicKey);
    if (filter.recipient !== undefined) add('recipient = ?', filter.recipient);
    const result = await this.pool.query(
      `UPDATE email_outbox SET status = 'cancelled', cancel_reason = $1, updated_at = $2 WHERE ${where.join(' AND ')}`,
      values,
    );
    return result.rowCount ?? 0;
  }

  async listForInvoices(invoiceIds: string[]) {
    if (invoiceIds.length === 0) return [];
    await this.ensureSchema();
    const result = await this.pool.query(
      'SELECT * FROM email_outbox WHERE invoice_id = ANY($1) ORDER BY created_at',
      [invoiceIds],
    );
    return result.rows.map((row) => this.map(row));
  }

  async isSuppressed(sellerPublicKey: string, email: string) {
    await this.ensureSchema();
    const result = await this.pool.query(
      'SELECT 1 FROM email_suppressions WHERE seller_public_key = $1 AND email = $2',
      [sellerPublicKey, email],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async suppress(sellerPublicKey: string, email: string, reason: string, now: Date) {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO email_suppressions (seller_public_key, email, reason, created_at)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [sellerPublicKey, email, reason, now],
    );
  }

  async getPreferences(sellerPublicKey: string) {
    await this.ensureSchema();
    const result = await this.pool.query(
      'SELECT receipt_on_paid, notify_seller_on_paid FROM email_preferences WHERE seller_public_key = $1',
      [sellerPublicKey],
    );
    const row = result.rows[0];
    return row
      ? { receiptOnPaid: Boolean(row.receipt_on_paid), notifySellerOnPaid: Boolean(row.notify_seller_on_paid) }
      : { ...DEFAULT_EMAIL_PREFERENCES };
  }

  async setPreferences(sellerPublicKey: string, preferences: EmailPreferences, now: Date) {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO email_preferences (seller_public_key, receipt_on_paid, notify_seller_on_paid, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (seller_public_key) DO UPDATE
       SET receipt_on_paid = EXCLUDED.receipt_on_paid,
           notify_seller_on_paid = EXCLUDED.notify_seller_on_paid,
           updated_at = EXCLUDED.updated_at`,
      [sellerPublicKey, preferences.receiptOnPaid, preferences.notifySellerOnPaid, now],
    );
    return { ...preferences };
  }
}
