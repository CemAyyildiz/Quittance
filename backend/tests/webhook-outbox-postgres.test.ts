/**
 * Postgres-gated outbox tests (issue #1257).
 * Skipped when DATABASE_URL is not configured.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

const hasDatabase = Boolean(process.env.DATABASE_URL);
const describeWithDb = hasDatabase ? describe : describe.skip;

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';

describeWithDb('Postgres webhook outbox', () => {
  let postgresStorage: any;
  let pool: any;
  const invoiceIds: string[] = [];
  const txHashes: string[] = [];

  beforeAll(async () => {
    postgresStorage = (await import('../src/storage/postgres-storage')).default;
    pool = (await import('../src/config/database')).pool;
  });

  afterAll(async () => {
    if (!hasDatabase) return;
    for (const invoiceId of invoiceIds) {
      await pool.query('DELETE FROM invoices WHERE id = $1', [invoiceId]).catch(() => undefined);
    }
    await pool.query('DELETE FROM webhook_outbox WHERE invoice_id = ANY($1::text[])', [
      invoiceIds,
    ]).catch(() => undefined);
    await pool.end().catch(() => undefined);
  });

  it('claims a due row for only one of two concurrent lease workers', async () => {
    const invoiceId = `lease-${uuidv4()}`;
    invoiceIds.push(invoiceId);
    const eventId = uuidv4();
    await postgresStorage.enqueueWebhookDeliveries([
      {
        eventId,
        type: 'invoice.paid',
        payload: JSON.stringify({ id: eventId, type: 'invoice.paid', version: 1 }),
        sellerPublicKey: SELLER,
        invoiceId,
        createdAt: new Date(),
        nextAttemptAt: new Date(Date.now() - 1000),
      },
    ]);

    // Two workers race for the same due row with FOR UPDATE SKIP LOCKED.
    const [first, second] = await Promise.all([
      postgresStorage.claimDueWebhookDeliveries('worker-a', 10, 30_000),
      postgresStorage.claimDueWebhookDeliveries('worker-b', 10, 30_000),
    ]);

    const firstRows = first.filter((row: any) => row.invoiceId === invoiceId);
    const secondRows = second.filter((row: any) => row.invoiceId === invoiceId);
    expect(firstRows.length + secondRows.length).toBe(1);
    const claimed = firstRows[0] ?? secondRows[0];
    expect(claimed.status).toBe('leased');
    expect(claimed.attempts).toBe(1);
    expect(claimed.leaseOwner).toBe(firstRows.length ? 'worker-a' : 'worker-b');

    // The other worker sees no claimable copy while the lease is active.
    const third = await postgresStorage.claimDueWebhookDeliveries('worker-c', 10, 30_000);
    expect(third.filter((row: any) => row.invoiceId === invoiceId)).toHaveLength(0);

    // Expire the lease; another worker can resume it and increment attempts.
    await pool.query(
      `UPDATE webhook_outbox
       SET lease_expires_at = NOW() - INTERVAL '1 second'
       WHERE id = $1`,
      [claimed.id],
    );
    const resumed = await postgresStorage.claimDueWebhookDeliveries('worker-b', 10, 30_000);
    const resumedRow = resumed.find((row: any) => row.id === claimed.id);
    expect(resumedRow).toBeTruthy();
    expect(resumedRow.leaseOwner).toBe('worker-b');
    expect(resumedRow.attempts).toBe(2);

    await postgresStorage.recordWebhookAttempt({
      id: uuidv4(),
      deliveryId: claimed.id,
      attemptNumber: 2,
      attemptedAt: new Date(),
      outcome: 'delivered',
      statusCode: 200,
      durationMs: 12,
    });
    await postgresStorage.completeWebhookDelivery(claimed.id, 'worker-b', {
      status: 'delivered',
      deliveredAt: new Date(),
    });

    const attempts = await postgresStorage.listWebhookAttempts(claimed.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].outcome).toBe('delivered');
    const finalRow = await postgresStorage.getWebhookDeliveryById(claimed.id);
    expect(finalRow.status).toBe('delivered');
  });

  it('writes the outbox row atomically with markAsPaid and recordPayment', async () => {
    const invoice = await postgresStorage.createInvoice({
      sellerPublicKey: SELLER,
      amount: 2,
      assetCode: 'XLM',
      memo: `PGHOOK-${uuidv4().slice(0, 8)}`,
      expiresAt: new Date(Date.now() + 60_000),
    });
    invoiceIds.push(invoice.id);
    const txHash = `tx-${uuidv4()}`;
    txHashes.push(txHash);
    const eventId = uuidv4();
    const outbox = [
      {
        eventId,
        type: 'invoice.paid',
        payload: JSON.stringify({ id: eventId, type: 'invoice.paid', version: 1 }),
        sellerPublicKey: SELLER,
        invoiceId: invoice.id,
      },
    ];

    const paid = await postgresStorage.markAsPaid(
      invoice.id,
      txHash,
      'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      { ledger: 42, paidAt: new Date() },
      outbox,
    );
    expect(paid.status).toBe('PAID');
    const rows = await postgresStorage.listWebhookDeliveries(SELLER, { invoiceId: invoice.id });
    expect(rows).toHaveLength(1);
    expect(rows[0].eventId).toBe(eventId);
    expect(rows[0].destinationId).toBeNull();
  });

  it('writes the refund outbox row in the refund transaction', async () => {
    const invoice = await postgresStorage.createInvoice({
      sellerPublicKey: SELLER,
      amount: 2,
      assetCode: 'XLM',
      memo: `PGREFUND-${uuidv4().slice(0, 8)}`,
      expiresAt: new Date(Date.now() + 60_000),
    });
    invoiceIds.push(invoice.id);
    await postgresStorage.markAsPaid(
      invoice.id,
      `pay-${uuidv4()}`,
      'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      { ledger: 43, paidAt: new Date() },
    );

    const eventId = uuidv4();
    const refunded = await postgresStorage.markAsRefunded(
      invoice.id,
      `refund-${uuidv4()}`,
      { ledger: 44, refundedAt: new Date() },
      [{
        eventId,
        type: 'invoice.refunded',
        payload: JSON.stringify({ id: eventId, type: 'invoice.refunded', version: 1 }),
        sellerPublicKey: SELLER,
        invoiceId: invoice.id,
      }],
    );

    expect(refunded?.status).toBe('REFUNDED');
    const rows = await postgresStorage.listWebhookDeliveries(SELLER, { invoiceId: invoice.id });
    expect(rows.map((row: any) => row.eventId)).toContain(eventId);
  });
});
