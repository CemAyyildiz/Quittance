/**
 * email-outbox.test.ts
 *
 * Outbound email through the outbox (issue #1261), with a fake SMTP transport
 * and a controllable clock: 202 + dedupe on the send route, retry with
 * backoff, permanent failure and suppression, signed unsubscribe, per-invoice
 * and per-seller limits, the automatic receipt on payment, reminders, and the
 * send-time checks that cancel stale messages.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import app from '../src/server-mvp';
import memoryStorage from '../src/storage/memory-storage';
import invoiceService from '../src/services/invoice-memory.service';
import {
  EmailOutbox,
  MemoryOutboxStore,
  setEmailOutbox,
  type EmailOutboxConfig,
  type EmailTransport,
  type OutboundMessage,
} from '../src/email';
import { sellerAuthorization } from './seller-session-fixture';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const OTHER_SELLER = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const DAY = 24 * 60 * 60 * 1000;

class FakeTransport implements EmailTransport {
  configured = true;
  sent: OutboundMessage[] = [];
  failures: unknown[] = [];
  isConfigured() {
    return this.configured;
  }
  async send(message: OutboundMessage) {
    const failure = this.failures.shift();
    if (failure) throw failure;
    this.sent.push(message);
  }
}

let transport: FakeTransport;
let store: MemoryOutboxStore;
let outbox: EmailOutbox;
let offsetMs = 0;
let memoCounter = 0;

function makeOutbox(config: Partial<EmailOutboxConfig> = {}) {
  transport = new FakeTransport();
  store = new MemoryOutboxStore();
  outbox = new EmailOutbox({
    store,
    transport,
    loadInvoice: async (id) => memoryStorage.getInvoiceById(id) as any,
    recordSent: (invoiceId, template, at) => {
      memoryStorage.appendStatusEvent(invoiceId, 'EMAIL_SENT', undefined, at, template);
    },
    now: () => new Date(Date.now() + offsetMs),
    random: () => 0,
    config: {
      frontendUrl: 'https://app.example',
      apiUrl: 'https://api.example',
      baseDelayMs: 1000,
      maxDelayMs: 60_000,
      maxAttempts: 4,
      reminderLeadMs: DAY,
      perInvoiceLimit: 8,
      perSellerLimit: 200,
      ...config,
    },
  });
  setEmailOutbox(outbox);
}

function seed(overrides: Record<string, unknown> = {}) {
  memoCounter += 1;
  return memoryStorage.createInvoice({
    sellerPublicKey: SELLER,
    sellerEmail: 'seller@shop.example',
    amount: 12.5,
    assetCode: 'XLM',
    memo: `MAIL-${memoCounter}`,
    customerName: 'Ada',
    customerEmail: 'Ada@Customer.example',
    description: 'Consulting',
    expiresAt: new Date(Date.now() + 3 * DAY),
    ...overrides,
  });
}

function send(id: string, body: Record<string, unknown> = {}) {
  return request(app)
    .post(`/api/invoices/${id}/send`)
    .set('Authorization', sellerAuthorization(SELLER))
    .send(body);
}

/** Let fire-and-forget lifecycle hooks finish. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

function advance(ms: number) {
  offsetMs += ms;
}

beforeEach(() => {
  memoryStorage.clear();
  offsetMs = 0;
  memoCounter = 0;
  makeOutbox();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  setEmailOutbox(null);
  vi.restoreAllMocks();
});

describe('POST /api/invoices/:id/send', () => {
  it('queues the invoice email and answers 202 with the message id, without touching SMTP', async () => {
    const invoice = seed();
    const res = await send(invoice.id);

    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({ template: 'invoice_issued', status: 'queued', duplicate: false });
    expect(typeof res.body.data.messageId).toBe('string');
    expect(transport.sent).toHaveLength(0);

    await outbox.runOnce();
    expect(transport.sent).toHaveLength(1);
    const [mail] = transport.sent;
    expect(mail.to).toBe('ada@customer.example');
    expect(mail.subject).toContain('12.5 XLM');
    expect(mail.text).toContain(`https://app.example/pay/${invoice.id}`);
    expect(mail.headers['List-Unsubscribe']).toMatch(/^<https:\/\/api\.example\/api\/email\/unsubscribe\?token=/);
    expect(mail.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  it('deduplicates a repeated request into the same message', async () => {
    const invoice = seed();
    const first = await send(invoice.id);
    const second = await send(invoice.id);
    expect(second.status).toBe(202);
    expect(second.body.data.messageId).toBe(first.body.data.messageId);
    expect(second.body.data.duplicate).toBe(true);

    await outbox.runOnce();
    const third = await send(invoice.id);
    expect(third.body.data).toMatchObject({ messageId: first.body.data.messageId, status: 'sent', duplicate: true });
    await outbox.runOnce();
    expect(transport.sent).toHaveLength(1);
  });

  it('sends again only on an explicit resend', async () => {
    const invoice = seed();
    const first = await send(invoice.id);
    const again = await send(invoice.id, { resend: true });
    expect(again.body.data.messageId).not.toBe(first.body.data.messageId);
    await outbox.runOnce();
    expect(transport.sent).toHaveLength(2);
  });

  it('is limited to the owning seller', async () => {
    const invoice = seed();
    // Another seller's session gets the same answer as a missing invoice.
    const res = await request(app)
      .post(`/api/invoices/${invoice.id}/send`)
      .set('Authorization', sellerAuthorization(OTHER_SELLER))
      .send({ sellerPublicKey: SELLER });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('INVOICE_NOT_FOUND');
    const anonymous = await request(app).post(`/api/invoices/${invoice.id}/send`).send({ sellerPublicKey: SELLER });
    expect(anonymous.status).toBe(401);
  });

  it('refuses with a clear code when SMTP is not configured', async () => {
    transport.configured = false;
    const res = await send(seed().id);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SMTP_NOT_CONFIGURED');
    expect(store.all()).toHaveLength(0);
  });

  it('requires a customer email and rejects a header-injecting one', async () => {
    const none = await send(seed({ customerEmail: undefined }).id);
    expect(none.status).toBe(400);
    expect(none.body.code).toBe('CUSTOMER_EMAIL_REQUIRED');

    const injected = await send(seed({ customerEmail: 'a@b.example\r\nBcc: evil@x.example' }).id);
    expect(injected.status).toBe(400);
    expect(store.all()).toHaveLength(0);
  });

  it('keeps names and descriptions out of headers and markup', async () => {
    const invoice = seed({
      customerName: 'Eve\r\nBcc: evil@x.example',
      description: '<script>alert(1)</script>',
      sellerName: 'Shop\nX-Evil: 1',
    });
    await send(invoice.id);
    await outbox.runOnce();
    const [mail] = transport.sent;
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(Object.values(mail.headers).join('')).not.toMatch(/[\r\n]/);
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('&lt;script&gt;');
  });

  it('only sends invoice emails for pending invoices and receipts for paid ones', async () => {
    const pending = seed();
    const receipt = await send(pending.id, { template: 'receipt' });
    expect(receipt.status).toBe(409);
    expect(receipt.body.code).toBe('TEMPLATE_NOT_APPLICABLE');

    const bad = await send(pending.id, { template: 'payment_received' });
    expect(bad.status).toBe(400);
  });
});

describe('limits', () => {
  it('enforces the per-invoice limit when enqueueing', async () => {
    makeOutbox({ perInvoiceLimit: 3 });
    const invoice = seed({ expiresAt: new Date(Date.now() + DAY / 2) }); // no reminder
    for (let i = 0; i < 3; i += 1) {
      expect((await send(invoice.id, { resend: true })).status).toBe(202);
    }
    const limited = await send(invoice.id, { resend: true });
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('EMAIL_RATE_LIMITED');

    // The window moves on.
    advance(DAY + 1);
    expect((await send(invoice.id, { resend: true })).status).toBe(202);
  });

  it('enforces the per-seller limit across invoices', async () => {
    makeOutbox({ perSellerLimit: 2 });
    const short = { expiresAt: new Date(Date.now() + DAY / 2) };
    expect((await send(seed(short).id)).status).toBe(202);
    expect((await send(seed(short).id)).status).toBe(202);
    expect((await send(seed(short).id)).status).toBe(429);
  });
});

describe('delivery', () => {
  it('retries transient failures with backoff, then sends', async () => {
    const invoice = seed({ expiresAt: new Date(Date.now() + DAY / 2) });
    transport.failures.push(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    transport.failures.push(Object.assign(new Error('try later'), { responseCode: 421 }));
    const { body } = await send(invoice.id);

    await outbox.runOnce();
    let message = (await store.get(body.data.messageId))!;
    expect(message).toMatchObject({ status: 'queued', attempts: 1 });
    expect(message.lastError).toContain('ETIMEDOUT');

    // Not due yet: nothing happens.
    await outbox.runOnce();
    expect((await store.get(body.data.messageId))!.attempts).toBe(1);

    advance(500); // first backoff: 1000ms, jitter 0 → 500ms
    await outbox.runOnce();
    message = (await store.get(body.data.messageId))!;
    expect(message).toMatchObject({ status: 'queued', attempts: 2 });

    advance(1000); // second backoff: 2000ms → 1000ms
    await outbox.runOnce();
    expect((await store.get(body.data.messageId))!).toMatchObject({ status: 'sent', attempts: 3 });
    expect(transport.sent).toHaveLength(1);
  });

  it('marks the message failed after the last attempt', async () => {
    makeOutbox({ maxAttempts: 2 });
    const invoice = seed({ expiresAt: new Date(Date.now() + DAY / 2) });
    transport.failures.push({ code: 'ECONNREFUSED' }, { code: 'ECONNREFUSED' });
    const { body } = await send(invoice.id);
    await outbox.runOnce();
    advance(60_000);
    await outbox.runOnce();
    expect((await store.get(body.data.messageId))!).toMatchObject({ status: 'failed', attempts: 2 });
  });

  it('fails a rejected recipient permanently and suppresses it for that seller only', async () => {
    const invoice = seed({ expiresAt: new Date(Date.now() + DAY / 2) });
    transport.failures.push(Object.assign(new Error('550 no such user'), { responseCode: 550 }));
    const { body } = await send(invoice.id);
    await outbox.runOnce();

    expect((await store.get(body.data.messageId))!).toMatchObject({ status: 'failed', attempts: 1 });
    expect(await store.isSuppressed(SELLER, 'ada@customer.example')).toBe(true);

    const again = await send(seed({ expiresAt: new Date(Date.now() + DAY / 2) }).id);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('RECIPIENT_SUPPRESSED');

    // Another seller can still reach the same address.
    const other = memoryStorage.createInvoice({
      sellerPublicKey: OTHER_SELLER,
      amount: 1,
      assetCode: 'XLM',
      memo: 'OTHER-1',
      customerEmail: 'ada@customer.example',
      expiresAt: new Date(Date.now() + DAY / 2),
    });
    const res = await request(app)
      .post(`/api/invoices/${other.id}/send`)
      .set('Authorization', sellerAuthorization(OTHER_SELLER))
      .send({});
    expect(res.status).toBe(202);
  });

  it('fails other permanent errors without suppressing the address', async () => {
    const invoice = seed({ expiresAt: new Date(Date.now() + DAY / 2) });
    transport.failures.push({ responseCode: 554, message: 'policy' });
    const { body } = await send(invoice.id);
    await outbox.runOnce();
    expect((await store.get(body.data.messageId))!.status).toBe('failed');
    expect(await store.isSuppressed(SELLER, 'ada@customer.example')).toBe(false);
  });

  it('records each send in status history and in the seller delivery summary', async () => {
    const invoice = seed({ expiresAt: new Date(Date.now() + DAY / 2) });
    await send(invoice.id);
    await outbox.runOnce();

    const history = memoryStorage.getStatusHistory(invoice.id);
    expect(history.at(-1)).toMatchObject({ status: 'EMAIL_SENT', detail: 'invoice_issued' });

    const seller = await request(app).get(`/api/invoices/${invoice.id}`)
      .set('Authorization', sellerAuthorization(SELLER));
    expect(seller.body.data.emailDelivery).toMatchObject({
      lastTemplate: 'invoice_issued',
      lastStatus: 'sent',
      queued: 0,
      failed: 0,
    });
    expect(typeof seller.body.data.emailDelivery.lastSentAt).toBe('string');

    const list = await request(app).get('/api/invoices').set('Authorization', sellerAuthorization(SELLER));
    expect(list.body.data[0].emailDelivery.lastStatus).toBe('sent');

    const payer = await request(app).get(`/api/invoices/${invoice.id}`);
    expect(payer.body.data.emailDelivery).toBeUndefined();
  });

  it('reclaims a message whose lease expired mid-send', async () => {
    const invoice = seed({ expiresAt: new Date(Date.now() + DAY / 2) });
    const { body } = await send(invoice.id);
    // A worker claimed it and died.
    await store.claimDue(new Date(Date.now() + offsetMs), 60_000, 10);
    await outbox.runOnce();
    expect(transport.sent).toHaveLength(0);
    advance(60_000);
    await outbox.runOnce();
    expect((await store.get(body.data.messageId))!.status).toBe('sent');
  });
});

describe('send-time checks', () => {
  it('cancels a queued message when the customer email is erased', async () => {
    const invoice = seed({ expiresAt: new Date(Date.now() + DAY / 2) });
    const { body } = await send(invoice.id);
    memoryStorage.updateInvoice(invoice.id, { customerEmail: undefined });
    await outbox.runOnce();
    expect(transport.sent).toHaveLength(0);
    expect((await store.get(body.data.messageId))!).toMatchObject({
      status: 'cancelled',
      cancelReason: 'recipient-changed',
    });
  });

  it('cancels a queued invoice email once the invoice is no longer pending', async () => {
    const invoice = seed({ expiresAt: new Date(Date.now() + DAY / 2) });
    const { body } = await send(invoice.id);
    memoryStorage.updateInvoice(invoice.id, { status: 'CANCELLED' });
    await outbox.runOnce();
    expect((await store.get(body.data.messageId))!.cancelReason).toBe('invoice-cancelled');
  });
});

describe('reminders', () => {
  it('schedules a reminder before expiry and cancels it when the invoice is paid first', async () => {
    const invoice = seed({ expiresAt: new Date(Date.now() + 3 * DAY) });
    await send(invoice.id);
    await outbox.runOnce();

    const reminder = store.all().find((m) => m.template === 'payment_reminder')!;
    expect(reminder.status).toBe('queued');
    expect(reminder.notBefore.getTime()).toBe(new Date(invoice.expiresAt).getTime() - DAY);
    expect(transport.sent).toHaveLength(1); // not due yet

    await invoiceService.markAsPaid(invoice.id, 'c'.repeat(64), PAYER, 100);
    await settle();
    expect((await store.get(reminder.id))!).toMatchObject({ status: 'cancelled', cancelReason: 'invoice-paid' });

    advance(3 * DAY);
    await outbox.runOnce();
    expect(transport.sent.some((m) => m.subject.startsWith('Reminder'))).toBe(false);
  });

  it('cancels a due reminder for an invoice paid without passing through the hook', async () => {
    const invoice = seed({ expiresAt: new Date(Date.now() + 3 * DAY) });
    await send(invoice.id);
    await outbox.runOnce();
    memoryStorage.updateInvoice(invoice.id, { status: 'PAID' });
    advance(2 * DAY + 1);
    await outbox.runOnce();
    const reminder = store.all().find((m) => m.template === 'payment_reminder')!;
    expect(reminder).toMatchObject({ status: 'cancelled', cancelReason: 'invoice-paid' });
  });

  it('sends the reminder when it is due', async () => {
    const invoice = seed({ expiresAt: new Date(Date.now() + 3 * DAY) });
    await send(invoice.id);
    await outbox.runOnce();
    advance(2 * DAY + 1);
    await outbox.runOnce();
    expect(transport.sent.map((m) => m.subject)).toEqual([
      expect.stringContaining('Invoice'),
      expect.stringContaining('Reminder'),
    ]);
  });

  it('moves the reminder when the expiry is extended', async () => {
    const invoice = seed({ expiresAt: new Date(Date.now() + 3 * DAY) });
    await send(invoice.id);
    await outbox.runOnce();
    const newExpiry = new Date(Date.now() + 10 * DAY);
    const res = await request(app)
      .post(`/api/invoices/${invoice.id}/extend-expiry`)
      .set('Authorization', sellerAuthorization(SELLER))
      .send({ expiresAt: newExpiry.toISOString() });
    expect(res.status).toBe(200);
    await settle();

    const reminders = store.all().filter((m) => m.template === 'payment_reminder');
    expect(reminders.find((m) => m.status === 'cancelled')?.cancelReason).toBe('expiry-changed');
    const live = reminders.find((m) => m.status === 'queued')!;
    expect(live.notBefore.getTime()).toBe(newExpiry.getTime() - DAY);
  });
});

describe('automatic receipt on payment', () => {
  it('notifies the seller and, when enabled, sends the customer a receipt with the proof link', async () => {
    const prefs = await request(app)
      .put('/api/email/preferences')
      .set('Authorization', sellerAuthorization(SELLER))
      .send({ receiptOnPaid: true });
    expect(prefs.body.data).toEqual({ receiptOnPaid: true, notifySellerOnPaid: true });

    const invoice = seed();
    await invoiceService.markAsPaid(invoice.id, 'd'.repeat(64), PAYER, 101);
    await settle();
    await outbox.runOnce();

    const byRecipient = Object.fromEntries(transport.sent.map((m) => [m.to, m]));
    expect(byRecipient['ada@customer.example'].subject).toContain('Receipt');
    expect(byRecipient['ada@customer.example'].text).toContain(`https://app.example/pay/${invoice.id}`);
    expect(byRecipient['ada@customer.example'].text).toContain('d'.repeat(64));
    expect(byRecipient['seller@shop.example'].subject).toContain('Payment received');
    expect(byRecipient['seller@shop.example'].text).toContain(`https://app.example/invoice/${invoice.id}`);
  });

  it('sends no receipt unless the seller enabled it, or without a customer email', async () => {
    const invoice = seed();
    await invoiceService.markAsPaid(invoice.id, 'e'.repeat(64), PAYER, 102);
    await settle();
    await outbox.runOnce();
    expect(transport.sent.map((m) => m.to)).toEqual(['seller@shop.example']);

    await outbox.setPreferences(SELLER, { receiptOnPaid: true, notifySellerOnPaid: false });
    const noEmail = seed({ customerEmail: undefined });
    await invoiceService.markAsPaid(noEmail.id, 'f'.repeat(64), PAYER, 103);
    await settle();
    await outbox.runOnce();
    expect(transport.sent).toHaveLength(1);
  });

  it('skips automatic mail silently when SMTP is not configured', async () => {
    transport.configured = false;
    const invoice = seed();
    await invoiceService.markAsPaid(invoice.id, '1'.repeat(64), PAYER, 104);
    await settle();
    expect(store.all()).toHaveLength(0);
  });
});

describe('GET /api/email/unsubscribe', () => {
  async function unsubscribeLink(): Promise<{ invoiceId: string; path: string }> {
    const invoice = seed({ expiresAt: new Date(Date.now() + 3 * DAY) });
    await send(invoice.id);
    await outbox.runOnce();
    const header = transport.sent[0].headers['List-Unsubscribe'];
    const url = new URL(header.slice(1, -1));
    return { invoiceId: invoice.id, path: `${url.pathname}${url.search}` };
  }

  it('suppresses the address for that seller without a session, and cancels its queued mail', async () => {
    const { path } = await unsubscribeLink();
    const res = await request(app).get(path);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Unsubscribed');

    expect(await store.isSuppressed(SELLER, 'ada@customer.example')).toBe(true);
    // The scheduled reminder is cancelled too.
    expect(store.all().find((m) => m.template === 'payment_reminder')!.status).toBe('cancelled');

    const blocked = await send(seed().id);
    expect(blocked.body.code).toBe('RECIPIENT_SUPPRESSED');
  });

  it('supports one-click POST from mail clients', async () => {
    const { path } = await unsubscribeLink();
    const res = await request(app)
      .post(path)
      .type('form')
      .send('List-Unsubscribe=One-Click');
    expect(res.status).toBe(200);
    expect(await store.isSuppressed(SELLER, 'ada@customer.example')).toBe(true);
  });

  it('rejects a tampered or missing token', async () => {
    const { path } = await unsubscribeLink();
    const tampered = path.replace(/token=([^.]+)\./, (_m, payload) => {
      const claim = JSON.parse(Buffer.from(decodeURIComponent(payload), 'base64url').toString());
      claim.e = 'someone-else@example.com';
      return `token=${Buffer.from(JSON.stringify(claim)).toString('base64url')}.`;
    });
    expect((await request(app).get(tampered)).status).toBe(400);
    expect((await request(app).get('/api/email/unsubscribe')).status).toBe(400);
    expect(await store.isSuppressed(SELLER, 'someone-else@example.com')).toBe(false);
  });
});

describe('GET/PUT /api/email/preferences', () => {
  it('defaults, validates and reports whether SMTP is configured', async () => {
    const res = await request(app).get('/api/email/preferences')
      .set('Authorization', sellerAuthorization(SELLER));
    expect(res.body.data).toEqual({ receiptOnPaid: false, notifySellerOnPaid: true, smtpConfigured: true });
    const anonymous = await request(app).get(`/api/email/preferences?sellerPublicKey=${SELLER}`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.code).toBe('SESSION_REQUIRED');
    const bad = await request(app)
      .put('/api/email/preferences')
      .set('Authorization', sellerAuthorization(SELLER))
      .send({ receiptOnPaid: 'yes' });
    expect(bad.status).toBe(400);
  });
});
