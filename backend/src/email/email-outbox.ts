/**
 * email-outbox.ts
 *
 * Outbound email through a persistent outbox (issue #1261).
 *
 * Requests never talk to SMTP. They enqueue a rendered message, deduplicated
 * per (invoice, template, recipient, content version), within per-invoice and
 * per-seller limits, and get its id back. A worker leases due messages and
 * sends them, retrying transient SMTP failures with capped exponential backoff
 * and jitter; a permanent failure marks the message failed, and a rejected
 * recipient is added to that seller's suppression list.
 *
 * Just before sending, the worker re-checks that the message still makes
 * sense: the invoice exists, a customer email has not been changed or erased,
 * an invoice/reminder email is for a still-pending invoice (a reminder also
 * for the same expiry), and the recipient has not unsubscribed. Otherwise the
 * message is cancelled, never sent.
 *
 * Automatic mail: when an invoice is paid, its queued invoice/reminder emails
 * are cancelled, the seller is told (if they have an email and want it) and
 * the customer gets a receipt with the proof link (if the seller enabled it).
 */

import { createHash } from 'crypto';
import { renderEmail, type EmailTemplate, type TemplateInvoice } from './email-templates';
import { buildUnsubscribeUrl, normalizeEmail, verifyUnsubscribeToken } from './unsubscribe';
import { classifySmtpError, describeSmtpError, type EmailTransport } from './email-transport';
import {
  DEFAULT_EMAIL_PREFERENCES,
  LIVE_STATUSES as LIVE,
  type EmailPreferences,
  type OutboxAudience,
  type OutboxMessage,
  type OutboxStore,
  type OutboxTrigger,
} from './outbox-store';
import logger, { errorFields } from '../utils/log';

/** The invoice fields the outbox reads. */
export interface OutboxInvoice extends TemplateInvoice {
  sellerPublicKey: string;
  sellerEmail?: string;
  customerEmail?: string;
  status: string;
  expiresAt: Date | string;
}

export interface EmailOutboxConfig {
  /** Base for pay / proof links (the web app). */
  frontendUrl: string;
  /** Public base of this API, for unsubscribe links. */
  apiUrl: string;
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  leaseMs: number;
  batchSize: number;
  /** How long before expiry the reminder goes out. */
  reminderLeadMs: number;
  perInvoiceLimit: number;
  perSellerLimit: number;
  limitWindowMs: number;
}

export interface EmailOutboxDeps {
  store: OutboxStore;
  transport: EmailTransport;
  loadInvoice(id: string): Promise<OutboxInvoice | null | undefined>;
  /** Record a successful send in the invoice's status history. */
  recordSent?(invoiceId: string, template: EmailTemplate, at: Date): Promise<void> | void;
  config?: Partial<EmailOutboxConfig>;
  now?: () => Date;
  random?: () => number;
}

export type EmailOutboxErrorCode =
  | 'SMTP_NOT_CONFIGURED'
  | 'CUSTOMER_EMAIL_REQUIRED'
  | 'SELLER_EMAIL_REQUIRED'
  | 'TEMPLATE_NOT_APPLICABLE'
  | 'RECIPIENT_SUPPRESSED'
  | 'EMAIL_RATE_LIMITED';

const ERROR_STATUS: Record<EmailOutboxErrorCode, number> = {
  SMTP_NOT_CONFIGURED: 503,
  CUSTOMER_EMAIL_REQUIRED: 400,
  SELLER_EMAIL_REQUIRED: 400,
  TEMPLATE_NOT_APPLICABLE: 409,
  RECIPIENT_SUPPRESSED: 409,
  EMAIL_RATE_LIMITED: 429,
};

export class EmailOutboxError extends Error {
  readonly status: number;
  constructor(readonly code: EmailOutboxErrorCode, message: string) {
    super(message);
    this.status = ERROR_STATUS[code];
  }
}

export interface EnqueueResult {
  message: OutboxMessage;
  /** True when an identical live message already existed. */
  duplicate: boolean;
}

export interface DeliverySummary {
  lastSentAt?: string;
  lastTemplate?: EmailTemplate;
  /** Status of the most recent message. */
  lastStatus?: OutboxMessage['status'];
  queued: number;
  failed: number;
}

const EMAIL_PATTERN = /^[^\s@<>,;:"\\()[\]]+@[^\s@<>,;:"\\()[\]]+\.[^\s@<>,;:"\\()[\]]+$/;

const AUDIENCE: Record<EmailTemplate, OutboxAudience> = {
  invoice_issued: 'customer',
  payment_reminder: 'customer',
  receipt: 'customer',
  payment_received: 'seller',
};

/** Templates only meaningful while the invoice is unpaid. */
const PENDING_TEMPLATES: EmailTemplate[] = ['invoice_issued', 'payment_reminder'];

function envInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

export function defaultOutboxConfig(): EmailOutboxConfig {
  const port = process.env.PORT || 3001;
  return {
    frontendUrl: process.env.FRONTEND_URL || 'http://localhost:3000',
    apiUrl: process.env.API_PUBLIC_URL || `http://localhost:${port}`,
    maxAttempts: envInt('EMAIL_MAX_ATTEMPTS', 6),
    baseDelayMs: envInt('EMAIL_RETRY_BASE_MS', 30_000),
    maxDelayMs: envInt('EMAIL_RETRY_MAX_MS', 60 * 60_000),
    leaseMs: envInt('EMAIL_LEASE_MS', 2 * 60_000),
    batchSize: envInt('EMAIL_BATCH_SIZE', 10),
    reminderLeadMs: envInt('EMAIL_REMINDER_LEAD_MS', 24 * 60 * 60_000),
    perInvoiceLimit: envInt('EMAIL_PER_INVOICE_LIMIT', 8),
    perSellerLimit: envInt('EMAIL_PER_SELLER_LIMIT', 200),
    limitWindowMs: envInt('EMAIL_LIMIT_WINDOW_MS', 24 * 60 * 60_000),
  };
}

function timeOf(value: Date | string | undefined): number {
  if (!value) return NaN;
  return (value instanceof Date ? value : new Date(value)).getTime();
}

export class EmailOutbox {
  readonly store: OutboxStore;
  private readonly transport: EmailTransport;
  private readonly config: EmailOutboxConfig;
  private readonly now: () => Date;
  private readonly random: () => number;
  private running: Promise<number> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly deps: EmailOutboxDeps) {
    this.store = deps.store;
    this.transport = deps.transport;
    this.config = { ...defaultOutboxConfig(), ...deps.config };
    this.now = deps.now ?? (() => new Date());
    this.random = deps.random ?? Math.random;
  }

  isConfigured(): boolean {
    return this.transport.isConfigured();
  }

  // ---- enqueueing ----------------------------------------------------------

  /**
   * Seller-requested email. Template defaults to the receipt for a paid
   * invoice and the invoice itself otherwise. `resend` deliberately sends an
   * identical email again (still within the limits).
   */
  async enqueueManual(
    invoice: OutboxInvoice,
    options: { template?: EmailTemplate; resend?: boolean } = {},
  ): Promise<EnqueueResult> {
    if (!this.isConfigured()) {
      throw new EmailOutboxError('SMTP_NOT_CONFIGURED', 'Email is not configured on this server');
    }
    const template =
      options.template ?? (invoice.status === 'PAID' ? 'receipt' : 'invoice_issued');
    this.assertApplicable(invoice, template);
    const result = await this.enqueue(invoice, template, 'manual', { resend: options.resend });
    // Issuing an invoice also schedules its reminder before expiry.
    if (template === 'invoice_issued') await this.scheduleReminder(invoice).catch(() => undefined);
    return result;
  }

  private assertApplicable(invoice: OutboxInvoice, template: EmailTemplate): void {
    if (PENDING_TEMPLATES.includes(template) && invoice.status !== 'PENDING') {
      throw new EmailOutboxError('TEMPLATE_NOT_APPLICABLE', 'Only a pending invoice can be sent');
    }
    if ((template === 'receipt' || template === 'payment_received') && invoice.status !== 'PAID') {
      throw new EmailOutboxError('TEMPLATE_NOT_APPLICABLE', 'A receipt needs a paid invoice');
    }
  }

  private recipientFor(invoice: OutboxInvoice, template: EmailTemplate): string {
    const raw = AUDIENCE[template] === 'seller' ? invoice.sellerEmail : invoice.customerEmail;
    if (!raw || !raw.trim()) {
      throw new EmailOutboxError(
        AUDIENCE[template] === 'seller' ? 'SELLER_EMAIL_REQUIRED' : 'CUSTOMER_EMAIL_REQUIRED',
        AUDIENCE[template] === 'seller' ? 'Seller email is required' : 'Customer email is required',
      );
    }
    // Header injection guard: one bare address, no whitespace (so no CR/LF),
    // no display name, no list separators.
    const email = normalizeEmail(raw);
    if (!EMAIL_PATTERN.test(email) || email.length > 254) {
      throw new EmailOutboxError(
        AUDIENCE[template] === 'seller' ? 'SELLER_EMAIL_REQUIRED' : 'CUSTOMER_EMAIL_REQUIRED',
        'Email address is not valid',
      );
    }
    return email;
  }

  private linkFor(invoice: OutboxInvoice, template: EmailTemplate): string {
    const base = this.config.frontendUrl.replace(/\/+$/, '');
    const id = encodeURIComponent(invoice.id);
    // The seller lands on their invoice page; customers on the public pay /
    // proof page, which shows the receipt once the invoice is paid.
    return template === 'payment_received' ? `${base}/invoice/${id}` : `${base}/pay/${id}`;
  }

  private async enqueue(
    invoice: OutboxInvoice,
    template: EmailTemplate,
    trigger: OutboxTrigger,
    options: { resend?: boolean; notBefore?: Date } = {},
  ): Promise<EnqueueResult> {
    const now = this.now();
    const recipient = this.recipientFor(invoice, template);
    const seller = invoice.sellerPublicKey;

    if (await this.store.isSuppressed(seller, recipient)) {
      throw new EmailOutboxError('RECIPIENT_SUPPRESSED', 'This address has unsubscribed from your emails');
    }

    const unsubscribeUrl = buildUnsubscribeUrl(this.config.apiUrl, { sellerPublicKey: seller, email: recipient });
    const rendered = renderEmail(template, invoice, {
      invoiceUrl: this.linkFor(invoice, template),
      unsubscribeUrl,
    });
    let contentVersion = createHash('sha256')
      .update(`${rendered.subject}\n${rendered.text}`)
      .digest('hex')
      .slice(0, 16);
    if (options.resend) contentVersion += `:resend:${now.getTime()}`;
    const dedupeKey = `${invoice.id}:${template}:${recipient}:${contentVersion}`;

    const since = new Date(now.getTime() - this.config.limitWindowMs);
    const [perInvoice, perSeller] = await Promise.all([
      this.store.countCreatedSince({ invoiceId: invoice.id }, since),
      this.store.countCreatedSince({ sellerPublicKey: seller }, since),
    ]);

    // An identical live message answers a repeated request, even at the
    // limit; only a new message counts against it.
    const existing = (await this.store.listForInvoices([invoice.id])).find(
      (m) => m.dedupeKey === dedupeKey && LIVE.includes(m.status),
    );
    if (existing) return { message: existing, duplicate: true };

    const result = await (async () => {
      if (perInvoice >= this.config.perInvoiceLimit || perSeller >= this.config.perSellerLimit) {
        throw new EmailOutboxError(
          'EMAIL_RATE_LIMITED',
          perInvoice >= this.config.perInvoiceLimit
            ? 'Too many emails for this invoice; try again later'
            : 'Too many emails from this seller; try again later',
        );
      }
      return this.store.insertIfAbsent(
        {
          dedupeKey,
          invoiceId: invoice.id,
          sellerPublicKey: seller,
          template,
          audience: AUDIENCE[template],
          recipient,
          contentVersion,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
          headers: {
            'List-Unsubscribe': `<${unsubscribeUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
          trigger,
          notBefore: options.notBefore ?? now,
        },
        now,
      );
    })();

    if (result.inserted && result.message.notBefore <= now) this.kick();
    return { message: result.message, duplicate: !result.inserted };
  }

  /** Queue the reminder for `lead` before expiry, if that is still ahead. */
  private async scheduleReminder(invoice: OutboxInvoice): Promise<void> {
    if (invoice.status !== 'PENDING' || !invoice.customerEmail) return;
    const expiry = timeOf(invoice.expiresAt);
    if (!Number.isFinite(expiry)) return;
    const at = new Date(expiry - this.config.reminderLeadMs);
    if (at.getTime() <= this.now().getTime() + 60_000) return;
    await this.enqueue(invoice, 'payment_reminder', 'automatic', { notBefore: at });
  }

  // ---- invoice lifecycle hooks ---------------------------------------------

  /** Paid: cancel unpaid-invoice mail, notify the seller, send the receipt. */
  async onInvoicePaid(invoice: OutboxInvoice): Promise<void> {
    await this.store.cancelQueued(
      { invoiceId: invoice.id, templates: PENDING_TEMPLATES },
      'invoice-paid',
      this.now(),
    );
    if (!this.isConfigured()) return;
    const preferences = await this.store.getPreferences(invoice.sellerPublicKey);
    const jobs: EmailTemplate[] = [];
    if (preferences.notifySellerOnPaid && invoice.sellerEmail) jobs.push('payment_received');
    if (preferences.receiptOnPaid && invoice.customerEmail) jobs.push('receipt');
    for (const template of jobs) {
      try {
        await this.enqueue(invoice, template, 'automatic');
      } catch (error) {
        logger.warn(`Automatic ${template} email skipped for ${invoice.id}`, errorFields(error));
      }
    }
  }

  /** Voided, uncollectible or expired: nothing unpaid-related goes out any more. */
  async onInvoiceClosed(invoiceId: string, reason: string): Promise<void> {
    await this.store.cancelQueued({ invoiceId, templates: PENDING_TEMPLATES }, reason, this.now());
  }

  /** Expiry moved: the old reminder is wrong; schedule one for the new expiry. */
  async onExpiryChanged(invoice: OutboxInvoice): Promise<void> {
    await this.store.cancelQueued(
      { invoiceId: invoice.id, templates: ['payment_reminder'] },
      'expiry-changed',
      this.now(),
    );
    const issued = (await this.store.listForInvoices([invoice.id])).some(
      (m) => m.template === 'invoice_issued' && LIVE.includes(m.status),
    );
    if (issued && this.isConfigured()) {
      await this.scheduleReminder(invoice).catch((error) =>
        logger.warn(`Reminder not rescheduled for ${invoice.id}`, errorFields(error)),
      );
    }
  }

  // ---- unsubscribe and preferences -----------------------------------------

  /** Returns the claim on success, null for an invalid link. */
  async unsubscribe(token: unknown): Promise<{ sellerPublicKey: string; email: string } | null> {
    const claim = verifyUnsubscribeToken(token);
    if (!claim) return null;
    const now = this.now();
    await this.store.suppress(claim.sellerPublicKey, claim.email, 'unsubscribed', now);
    await this.store.cancelQueued(
      { sellerPublicKey: claim.sellerPublicKey, recipient: claim.email },
      'unsubscribed',
      now,
    );
    return claim;
  }

  getPreferences(sellerPublicKey: string): Promise<EmailPreferences> {
    return this.store.getPreferences(sellerPublicKey);
  }

  async setPreferences(sellerPublicKey: string, patch: Partial<EmailPreferences>): Promise<EmailPreferences> {
    const current = await this.store.getPreferences(sellerPublicKey);
    return this.store.setPreferences(
      sellerPublicKey,
      { ...DEFAULT_EMAIL_PREFERENCES, ...current, ...patch },
      this.now(),
    );
  }

  // ---- seller-facing summary -----------------------------------------------

  async summaries(invoiceIds: string[]): Promise<Map<string, DeliverySummary>> {
    const out = new Map<string, DeliverySummary>();
    for (const id of invoiceIds) out.set(id, { queued: 0, failed: 0 });
    const messages = await this.store.listForInvoices(invoiceIds);
    messages.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    for (const message of messages) {
      const summary = out.get(message.invoiceId)!;
      if (message.status === 'queued' || message.status === 'sending') summary.queued += 1;
      if (message.status === 'failed') summary.failed += 1;
      if (message.status === 'sent' && message.sentAt) {
        if (!summary.lastSentAt || message.sentAt.toISOString() > summary.lastSentAt) {
          summary.lastSentAt = message.sentAt.toISOString();
        }
      }
      // A reminder scheduled for later is not the "latest" news.
      if (message.notBefore.getTime() <= this.now().getTime() || message.status !== 'queued') {
        summary.lastTemplate = message.template;
        summary.lastStatus = message.status;
      }
    }
    return out;
  }

  // ---- worker ----------------------------------------------------------------

  /** Send every due message once. Never overlaps itself. Returns messages handled. */
  runOnce(): Promise<number> {
    if (this.running) return this.running;
    this.running = this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(): Promise<number> {
    let handled = 0;
    for (;;) {
      if (this.stopped) break;
      const claimed = await this.store.claimDue(this.now(), this.config.leaseMs, this.config.batchSize);
      if (claimed.length === 0) break;
      for (const message of claimed) {
        try {
          await this.deliver(message);
        } catch (error) {
          logger.error(`Email ${message.id} could not be processed`, errorFields(error));
        }
        handled += 1;
      }
      if (claimed.length < this.config.batchSize) break;
    }
    return handled;
  }

  /** Capped exponential backoff with equal jitter. */
  private backoff(attempt: number): number {
    const ceiling = Math.min(this.config.maxDelayMs, this.config.baseDelayMs * 2 ** Math.max(attempt - 1, 0));
    return Math.round(ceiling / 2 + this.random() * (ceiling / 2));
  }

  /** Why the message must not be sent any more, or null if it still should. */
  private async cancelReason(message: OutboxMessage): Promise<string | null> {
    if (await this.store.isSuppressed(message.sellerPublicKey, message.recipient)) return 'suppressed';
    const invoice = await this.deps.loadInvoice(message.invoiceId);
    if (!invoice) return 'invoice-missing';
    const current = message.audience === 'seller' ? invoice.sellerEmail : invoice.customerEmail;
    if (!current || normalizeEmail(current) !== message.recipient) return 'recipient-changed';
    if (PENDING_TEMPLATES.includes(message.template) && invoice.status !== 'PENDING') {
      return `invoice-${String(invoice.status).toLowerCase()}`;
    }
    if (message.template === 'payment_reminder') {
      const expiry = timeOf(invoice.expiresAt);
      if (!Number.isFinite(expiry) || expiry <= this.now().getTime()) return 'invoice-expired';
      if (message.notBefore.getTime() !== expiry - this.config.reminderLeadMs) return 'expiry-changed';
    }
    if ((message.template === 'receipt' || message.template === 'payment_received') && invoice.status !== 'PAID' && invoice.status !== 'REFUNDED') {
      return 'invoice-not-paid';
    }
    return null;
  }

  private async deliver(message: OutboxMessage): Promise<void> {
    const reason = await this.cancelReason(message);
    if (reason) {
      await this.store.update(message.id, { status: 'cancelled', cancelReason: reason, leaseUntil: undefined }, this.now(), 'sending');
      return;
    }

    const attempt = message.attempts + 1;
    try {
      await this.transport.send({
        to: message.recipient,
        subject: message.subject,
        text: message.text,
        html: message.html,
        headers: { ...message.headers, 'X-Quittance-Message-Id': message.id },
      });
    } catch (error) {
      const kind = classifySmtpError(error);
      const lastError = describeSmtpError(error);
      const now = this.now();
      if (kind === 'transient' && attempt < this.config.maxAttempts) {
        await this.store.update(
          message.id,
          {
            status: 'queued',
            attempts: attempt,
            lastError,
            leaseUntil: undefined,
            nextAttemptAt: new Date(now.getTime() + this.backoff(attempt)),
          },
          now,
          'sending',
        );
        return;
      }
      await this.store.update(
        message.id,
        { status: 'failed', attempts: attempt, lastError, leaseUntil: undefined },
        now,
        'sending',
      );
      if (kind === 'rejected-recipient') {
        await this.store.suppress(message.sellerPublicKey, message.recipient, 'rejected', now);
        await this.store.cancelQueued(
          { sellerPublicKey: message.sellerPublicKey, recipient: message.recipient },
          'suppressed',
          now,
        );
      }
      return;
    }

    const sentAt = this.now();
    await this.store.update(
      message.id,
      { status: 'sent', attempts: attempt, sentAt, leaseUntil: undefined, lastError: undefined },
      sentAt,
      'sending',
    );
    try {
      await this.deps.recordSent?.(message.invoiceId, message.template, sentAt);
    } catch (error) {
      logger.warn(`Could not record email ${message.id} in status history`, errorFields(error));
    }
  }

  /** Run a pass soon (after an enqueue), without waiting for the timer. */
  private kick(): void {
    if (!this.timer || this.stopped) return;
    setImmediate(() => {
      void this.runOnce().catch((error) => logger.error('Email outbox pass failed', errorFields(error)));
    });
  }

  start(intervalMs = envInt('EMAIL_WORKER_INTERVAL_MS', 5_000)): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.runOnce().catch((error) => logger.error('Email outbox pass failed', errorFields(error)));
    }, intervalMs);
    this.timer.unref?.();
  }

  /** Stop the timer and wait for a pass in progress to finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }
}
