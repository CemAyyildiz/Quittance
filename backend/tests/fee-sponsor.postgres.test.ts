import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';

// Runs against the disposable database of the invoice-store CI job.
const databaseUrl = process.env.INVOICE_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)('fee sponsorship limits in PostgreSQL', () => {
  let close: (() => Promise<void>) | undefined;
  afterAll(async () => { await close?.(); });

  it('enforces invoice, payer and daily budget limits under concurrency', async () => {
    process.env.DATABASE_URL = databaseUrl!;
    (await import('../src/config/env')).resetConfigForTests();
    const { postgresFeeSponsorStore: store } = await import('../src/services/fee-sponsor.service');
    const { pool } = await import('../src/config/database');
    close = () => pool.end();
    await pool.query('DROP TABLE IF EXISTS fee_sponsorships');

    const sponsor = Keypair.random().publicKey();
    const record = (overrides: Partial<{ invoiceId: string; payer: string; innerHash: string }> = {}) => {
      const innerHash = overrides.innerHash ?? randomBytes(32).toString('hex');
      return {
        innerHash,
        invoiceId: overrides.invoiceId ?? randomUUID(),
        payer: overrides.payer ?? Keypair.random().publicKey(),
        sponsor,
        feeStroops: 200n,
        signedXdr: `envelope-${innerHash}`,
      };
    };
    const limits = { perInvoice: 2, perPayerDaily: 2, dailyBudgetStroops: 1_000n };

    const results = await Promise.allSettled(Array.from({ length: 8 }, () => store.reserve(record(), limits)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(5);
    expect(results.filter((result) => result.status === 'rejected')
      .every((result) => (result as PromiseRejectedResult).reason.status === 429)).toBe(true);

    const roomy = { ...limits, dailyBudgetStroops: 1_000_000n };
    const invoiceId = randomUUID();
    await store.reserve(record({ invoiceId }), roomy);
    await store.reserve(record({ invoiceId }), roomy);
    await expect(store.reserve(record({ invoiceId }), roomy)).rejects.toMatchObject({ status: 429 });

    const payer = Keypair.random().publicKey();
    await store.reserve(record({ payer }), roomy);
    await store.reserve(record({ payer }), roomy);
    await expect(store.reserve(record({ payer }), roomy)).rejects.toMatchObject({ status: 429 });

    const first = record();
    const repeat = { ...record({ innerHash: first.innerHash }), signedXdr: 'other-envelope' };
    const [a, b] = await Promise.all([store.reserve(first, roomy), store.reserve(repeat, roomy)]);
    expect(a).toBe(b);
    expect(await store.find(first.innerHash)).toBe(a);
    const { rows } = await pool.query('SELECT COUNT(*) AS n FROM fee_sponsorships WHERE inner_hash = $1', [first.innerHash]);
    expect(Number(rows[0].n)).toBe(1);
  });
});
