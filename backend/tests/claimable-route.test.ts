import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const getTransaction = vi.fn();

vi.mock('../src/services/stellar.service', () => ({
  default: { getTransaction: (hash: string) => getTransaction(hash) },
}));

const { default: app } = await import('../src/server-mvp');
const { default: storage } = await import('../src/storage/memory-storage');
const { CLAIMABLE_RECLAIM_GRACE_MS } = await import('../src/utils/claimable-settlement');

let server: Server;
let baseUrl: string;

function seedInvoice() {
  const expiresAt = new Date(Date.now() + 60_000);
  return storage.createInvoice({
    sellerPublicKey: SELLER,
    amount: 12.5,
    assetCode: 'XLM',
    memo: `CB-${Date.now()}`,
    expiresAt,
  });
}

function createReceipt(invoice: ReturnType<typeof seedInvoice>, overrides: {
  claimants?: Array<Record<string, unknown>>;
  amount?: string;
} = {}) {
  const reclaimAt = new Date(invoice.expiresAt.getTime() + CLAIMABLE_RECLAIM_GRACE_MS);
  return {
    transaction: {
      successful: true,
      source_account: PAYER,
      memo: invoice.memo,
      memo_type: 'text',
      ledger_sequence: 123,
      created_at: new Date().toISOString(),
      preconditions: {
        timebounds: { min_time: '0', max_time: String(Math.floor(invoice.expiresAt.getTime() / 1000)) },
      },
    },
    operations: [{
      type: 'create_claimable_balance',
      source_account: PAYER,
      balance_id: `balance-${invoice.id}`,
      asset_type: 'native',
      amount: overrides.amount ?? '12.5',
      claimants: overrides.claimants ?? [
        { destination: SELLER, predicate: { unconditional: true } },
        { destination: PAYER, predicate: { not: { before_absolute_time: reclaimAt.toISOString() } } },
      ],
    }],
  };
}

async function post(id: string, hash: string, sellerPublicKey?: string) {
  const response = await fetch(`${baseUrl}/api/invoices/${id}/claimable/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ txHash: hash, sellerPublicKey }),
  });
  return { status: response.status, body: await response.json() as any };
}

beforeEach(async () => {
  storage.clear();
  getTransaction.mockReset();
  delete process.env.DATABASE_URL;
  await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('claimable balance invoice route', () => {
  it('records a matching balance, then marks it paid after the seller claims', async () => {
    const invoice = seedInvoice();
    const fundingHash = 'a'.repeat(64);
    getTransaction.mockResolvedValueOnce(createReceipt(invoice));

    const created = await post(invoice.id, fundingHash);
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({
      status: 'CLAIMABLE',
      paymentTxHash: fundingHash,
      claimableBalanceId: `balance-${invoice.id}`,
      payerPublicKey: PAYER,
    });

    const claimHash = 'b'.repeat(64);
    getTransaction.mockResolvedValueOnce({
      transaction: {
        successful: true,
        source_account: SELLER,
        ledger_sequence: 124,
        created_at: new Date().toISOString(),
      },
      operations: [{
        type: 'claim_claimable_balance',
        source_account: SELLER,
        balance_id: `balance-${invoice.id}`,
      }],
    });
    const claimed = await post(invoice.id, claimHash, SELLER);

    expect(claimed.status).toBe(200);
    expect(claimed.body.data).toMatchObject({
      status: 'PAID',
      paymentTxHash: fundingHash,
      claimTxHash: claimHash,
    });
    expect(claimed.body.data.proofDigest).toEqual(expect.any(String));
  });

  it('rejects an unconditional payer reclaim predicate', async () => {
    const invoice = seedInvoice();
    const receipt = createReceipt(invoice);
    receipt.operations[0].claimants[1].predicate = { unconditional: true };
    getTransaction.mockResolvedValueOnce(receipt);

    const result = await post(invoice.id, 'c'.repeat(64));
    expect(result.status).toBe(400);
    expect(result.body.code).toBe('CLAIMABLE_MISMATCH');
    expect(storage.getInvoiceById(invoice.id)?.status).toBe('PENDING');
  });

  it('expires the invoice when the payer reclaims after the grace period', async () => {
    const invoice = seedInvoice();
    const fundingHash = 'd'.repeat(64);
    getTransaction.mockResolvedValueOnce(createReceipt(invoice));
    expect((await post(invoice.id, fundingHash)).status).toBe(200);

    const reclaimHash = 'e'.repeat(64);
    const reclaimAt = new Date(invoice.expiresAt.getTime() + CLAIMABLE_RECLAIM_GRACE_MS);
    getTransaction.mockResolvedValueOnce({
      transaction: {
        successful: true,
        source_account: PAYER,
        ledger_sequence: 125,
        created_at: new Date(reclaimAt.getTime() + 1000).toISOString(),
      },
      operations: [{
        type: 'claim_claimable_balance',
        source_account: PAYER,
        balance_id: `balance-${invoice.id}`,
      }],
    });

    const result = await post(invoice.id, reclaimHash);
    expect(result.status).toBe(200);
    expect(result.body.data.status).toBe('EXPIRED');
    expect(result.body.data.claimableReclaimedAt).toBeDefined();
    expect((await storage.getStatusHistory(invoice.id)).at(-1)?.detail).toContain('reclaimed');
  });
});
