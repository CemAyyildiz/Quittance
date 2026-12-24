/**
 * PostgresOutboxStore against a real database (issue #1261).
 *
 * Skipped unless TEST_DATABASE_URL points at a disposable Postgres; the
 * tables it creates are dropped before and after the run.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Pool } from 'pg';
import { PostgresOutboxStore, type NewOutboxMessage } from '../src/email/outbox-store';

const url = process.env.TEST_DATABASE_URL;

function message(overrides: Partial<NewOutboxMessage> = {}): NewOutboxMessage {
  return {
    dedupeKey: 'inv-1:invoice_issued:a@b.example:v1',
    invoiceId: 'inv-1',
    sellerPublicKey: 'GSELLER',
    template: 'invoice_issued',
    audience: 'customer',
    recipient: 'a@b.example',
    contentVersion: 'v1',
    subject: 'S',
    text: 'T',
    html: '<p>H</p>',
    headers: { 'List-Unsubscribe': '<https://x>' },
    trigger: 'manual',
    notBefore: new Date('2026-12-22T00:00:00Z'),
    ...overrides,
  };
}

describe.skipIf(!url)('PostgresOutboxStore', () => {
  let pool: Pool;
  let store: PostgresOutboxStore;
  const t0 = new Date('2026-12-22T00:00:00Z');
  const at = (ms: number) => new Date(t0.getTime() + ms);

  const drop = () =>
    pool.query('DROP TABLE IF EXISTS email_outbox, email_suppressions, email_preferences');

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    await drop();
  });

  afterAll(async () => {
    await drop();
    await pool.end();
  });

  beforeEach(async () => {
    store = new PostgresOutboxStore(pool);
    await store.get('00000000-0000-0000-0000-000000000000'); // create schema
    await pool.query('TRUNCATE email_outbox, email_suppressions, email_preferences');
  });

  it('dedupes live messages and allows a new one after failure', async () => {
    const first = await store.insertIfAbsent(message(), t0);
    const second = await store.insertIfAbsent(message(), t0);
    expect(first.inserted).toBe(true);
    expect(second).toMatchObject({ inserted: false, message: { id: first.message.id } });
    expect(first.message.headers).toEqual({ 'List-Unsubscribe': '<https://x>' });

    await store.update(first.message.id, { status: 'failed' }, t0);
    const third = await store.insertIfAbsent(message(), t0);
    expect(third.inserted).toBe(true);
  });

  it('dedupes under concurrent inserts', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => store.insertIfAbsent(message(), t0)),
    );
    expect(results.filter((r) => r.inserted)).toHaveLength(1);
    expect(new Set(results.map((r) => r.message.id)).size).toBe(1);
  });

  it('claims due rows once across concurrent workers, and reclaims expired leases', async () => {
    for (let i = 0; i < 6; i += 1) {
      await store.insertIfAbsent(message({ dedupeKey: `k${i}` }), t0);
    }
    await store.insertIfAbsent(message({ dedupeKey: 'later', notBefore: at(60_000) }), t0);

    const [a, b, c] = await Promise.all([
      store.claimDue(at(1), 30_000, 3),
      store.claimDue(at(1), 30_000, 3),
      store.claimDue(at(1), 30_000, 3),
    ]);
    const ids = [...a, ...b, ...c].map((m) => m.id);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    expect(a.every((m) => m.status === 'sending')).toBe(true);

    expect(await store.claimDue(at(2), 30_000, 10)).toHaveLength(0);
    // Leases expire; the not-yet-due row becomes due too.
    expect(await store.claimDue(at(60_000), 30_000, 10)).toHaveLength(7);
  });

  it('updates only from the expected status', async () => {
    const { message: m } = await store.insertIfAbsent(message(), t0);
    expect(await store.update(m.id, { status: 'sent', sentAt: at(5) }, at(5), 'sending')).toBeUndefined();
    const [claimed] = await store.claimDue(at(1), 30_000, 1);
    const sent = await store.update(claimed.id, { status: 'sent', attempts: 1, sentAt: at(5), leaseUntil: undefined }, at(5), 'sending');
    expect(sent).toMatchObject({ status: 'sent', attempts: 1, leaseUntil: undefined });
    expect(sent!.sentAt!.toISOString()).toBe(at(5).toISOString());
  });

  it('counts, cancels, lists, suppresses and stores preferences', async () => {
    await store.insertIfAbsent(message({ dedupeKey: 'a', template: 'invoice_issued' }), t0);
    await store.insertIfAbsent(message({ dedupeKey: 'b', template: 'payment_reminder' }), t0);
    await store.insertIfAbsent(message({ dedupeKey: 'c', invoiceId: 'inv-2' }), at(10));

    expect(await store.countCreatedSince({ invoiceId: 'inv-1' }, t0)).toBe(2);
    expect(await store.countCreatedSince({ sellerPublicKey: 'GSELLER' }, at(5))).toBe(1);

    expect(await store.cancelQueued({ invoiceId: 'inv-1', templates: ['payment_reminder'] }, 'paid', at(20))).toBe(1);
    const listed = await store.listForInvoices(['inv-1']);
    expect(listed.find((m) => m.template === 'payment_reminder')).toMatchObject({
      status: 'cancelled',
      cancelReason: 'paid',
    });

    expect(await store.isSuppressed('GSELLER', 'a@b.example')).toBe(false);
    await store.suppress('GSELLER', 'a@b.example', 'unsubscribed', t0);
    await store.suppress('GSELLER', 'a@b.example', 'again', t0);
    expect(await store.isSuppressed('GSELLER', 'a@b.example')).toBe(true);
    expect(await store.isSuppressed('GOTHER', 'a@b.example')).toBe(false);

    expect(await store.getPreferences('GSELLER')).toEqual({ receiptOnPaid: false, notifySellerOnPaid: true });
    await store.setPreferences('GSELLER', { receiptOnPaid: true, notifySellerOnPaid: false }, t0);
    expect(await store.getPreferences('GSELLER')).toEqual({ receiptOnPaid: true, notifySellerOnPaid: false });
  });
});
