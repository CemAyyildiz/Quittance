import { afterAll, describe, expect, it, vi } from 'vitest';
import { randomUUID, randomBytes } from 'node:crypto';
import { Account, Keypair, Networks, TransactionBuilder, type Horizon } from '@stellar/stellar-sdk';

// Opt-in and explicit: this test expects an isolated disposable Postgres database.
const databaseUrl = process.env.SPONSOR_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)('durable sponsorship caps in PostgreSQL', () => {
  let close: (() => Promise<void>) | undefined;
  afterAll(async () => { await close?.(); });

  it('serializes concurrent grants and limits repeat payers across invoices', async () => {
    process.env.DATABASE_URL = databaseUrl!;
    (await import('../src/config/env')).resetConfigForTests();
    const { reservePermit } = await import('../src/services/trustline-sponsor');
    const { pool } = await import('../src/config/database');
    close = () => pool.end();
    const sponsor = Keypair.random().publicKey();
    const origin = Keypair.random().publicKey();
    const assetIssuer = Keypair.random().publicKey();
    const grant = (payer = Keypair.random().publicKey()) => ({
      hash: randomBytes(32).toString('hex'), invoiceId: randomUUID(), sponsor, payer,
      assetCode: 'USDC', assetIssuer, expiresAt: new Date(Date.now() + 120_000),
    });
    const first = grant(origin);
    await reservePermit(first, 5_000_000n, 100_000_000n);
    await expect(reservePermit(grant(origin), 5_000_000n, 100_000_000n)).rejects.toMatchObject({ status: 429 });
    const results = await Promise.allSettled(Array.from({ length: 12 }, () =>
      reservePermit(grant(), 5_000_000n, 100_000_000n)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(9);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(3);
    const { rows } = await pool.query('SELECT * FROM trustline_sponsorships WHERE sponsor = $1', [sponsor]);
    expect(rows).toHaveLength(10);
    expect(rows.find(row => row.tx_hash === first.hash)).toMatchObject({
      invoice_id: first.invoiceId, payer: origin, asset_code: 'USDC', ledger: null,
    });

    const anotherSponsor = Keypair.random().publicKey();
    const lowCapacity = () => ({ ...grant(), sponsor: anotherSponsor });
    const lowResults = await Promise.allSettled([lowCapacity(), lowCapacity()].map(p =>
      reservePermit(p, 5_000_000n, 5_000_000n)));
    expect(lowResults.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(lowResults.filter(result => result.status === 'rejected')).toHaveLength(1);
  });

  it('issues a signed envelope through the invoice route and records a verified confirmation', async () => {
    process.env.DATABASE_URL = databaseUrl!;
    const sponsor = Keypair.random();
    const payer = Keypair.random();
    const seller = Keypair.random().publicKey();
    const issuer = Keypair.random().publicKey();
    process.env.SPONSORED_TRUSTLINE_SEED = sponsor.secret();
    process.env.SPONSORED_TRUSTLINE_SELLERS = seller;
    (await import('../src/config/env')).resetConfigForTests();
    const { server, NETWORK_PASSPHRASE } = await import('../src/config/stellar');
    const invoiceService = (await import('../src/services/invoice-memory.service')).default;
    const app = (await import('../src/server-mvp')).default;
    const request = (await import('supertest')).default;
    const id = randomUUID();
    vi.spyOn(invoiceService, 'getInvoiceById').mockResolvedValue({
      id, sellerPublicKey: seller, assetCode: 'USDC', assetIssuer: issuer,
      status: 'PENDING', sponsorshipEnabled: true, expiresAt: new Date(Date.now() + 500_000),
    });
    const fakeAccount = (address: string, balance: string) => Object.assign(new Account(address, '20'), {
      balances: [{ asset_type: 'native', balance, selling_liabilities: '0' }],
      subentry_count: 0, num_sponsoring: 0, num_sponsored: 0, flags: { auth_required: false },
    }) as unknown as Horizon.AccountResponse;
    vi.spyOn(server, 'loadAccount').mockImplementation(async address =>
      fakeAccount(address, address === payer.publicKey() ? '1.0001' : '100'));
    vi.spyOn(server, 'ledgers').mockReturnValue({
      order: () => ({ limit: () => ({ call: async () => ({ records: [{ base_reserve_in_stroops: 5000000 }] }) }) }),
    } as unknown as ReturnType<typeof server.ledgers>);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ network_passphrase: NETWORK_PASSPHRASE }))));
    try {
      const route = `/api/invoices/${id}/sponsor-trustline`;
      const invalid = await request(app).post(route).send({ payerAddress: payer.publicKey(), assetCode: 'XLM' });
      expect(invalid.status).toBe(400);
      const response = await request(app).post(route).send({ payerAddress: payer.publicKey() });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const grant = response.body.data;
      const tx = TransactionBuilder.fromXDR(grant.xdr, Networks.TESTNET);
      expect(tx.hash().toString('hex')).toBe(grant.txHash);
      expect(grant.sponsor).toBe(sponsor.publicKey());
      vi.spyOn(server, 'transactions').mockReturnValue({
        transaction: (hash: string) => ({ call: async () => ({ hash, ledger: 123, successful: true }) }),
      } as unknown as ReturnType<typeof server.transactions>);
      const confirmation = await request(app).post(route + '/confirm').send({ txHash: grant.txHash });
      expect(confirmation.status).toBe(200);
      expect(confirmation.body.data).toEqual({ txHash: grant.txHash, ledger: 123 });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      delete process.env.SPONSORED_TRUSTLINE_SEED;
      delete process.env.SPONSORED_TRUSTLINE_SELLERS;
    }
  });

});
