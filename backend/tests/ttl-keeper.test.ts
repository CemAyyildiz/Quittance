import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import * as StellarSdk from '@stellar/stellar-sdk';
import request from 'supertest';

import app from '../src/server-mvp';
import memoryStorage, { type Invoice } from '../src/storage/memory-storage';
import invoiceService from '../src/services/invoice-memory.service';
import { setConfigForTests, resetConfigForTests } from '../src/config/env';
import { clearRateLimitStore } from '../src/middleware/rate-limit-stub';
import { toInvoiceDTO } from '../src/utils/invoice-dto';
import { sellerAuthorization } from './seller-session-fixture';
import ttlKeeper, {
  TtlKeeper,
  buildAnchorLedgerKeyXdr,
  buildContractInstanceLedgerKey,
  estimateExpiryDate,
  KEEPER_MIN_BALANCE_STROOPS,
  type GetLedgerEntriesResult,
  type GetTxResult,
  type KeeperAccountInfo,
  type LedgerEntryInfo,
  type SendTxResult,
  type SimulateTxResult,
  type TtlKeeperRpcClient,
} from '../src/services/ttl-keeper.service';

const CONTRACT_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const KEEPER_KEYPAIR = StellarSdk.Keypair.random();
const SELLER_KEYPAIR = StellarSdk.Keypair.random();
const PAYER_KEYPAIR = StellarSdk.Keypair.random();
const INSTANCE_KEY_XDR = buildContractInstanceLedgerKey(CONTRACT_ID).toXDR('base64');

function createAnchoredInvoice(index: number): Invoice {
  const inv = memoryStorage.createInvoice({
    id: `inv-anchor-${index}`,
    sellerPublicKey: SELLER_KEYPAIR.publicKey(),
    amount: 25,
    assetCode: 'XLM',
    memo: `QT-ANC-${index}`,
  });
  memoryStorage.markAsPaid(inv.id, `${index.toString(16).padStart(64, 'a')}`, PAYER_KEYPAIR.publicKey(), {
    ledger: 1000 + index,
  });
  return memoryStorage.updateInvoice(inv.id, {
    anchoringTxHash: `${index.toString(16).padStart(64, 'b')}`,
  })!;
}

class FakeSorobanRpc implements TtlKeeperRpcClient {
  latestLedger = 100_000;
  entries = new Map<string, LedgerEntryInfo>();
  account: KeeperAccountInfo | null = {
    accountId: KEEPER_KEYPAIR.publicKey(),
    sequence: '100',
    balanceStroops: 100_000_000n, // 10 XLM
  };
  minResourceFee = 50_000n;
  failNextSends = 0;
  sendStatusOverride: SendTxResult['status'] | null = null;
  getTxStatusOverride: GetTxResult['status'] | null = null;
  sentTransactions: Array<{
    tx: StellarSdk.Transaction;
    opType: string;
    readOnlyKeys: string[];
    readWriteKeys: string[];
    extendTo?: number;
  }> = [];
  onBeforeSimulate?: (tx: StellarSdk.Transaction) => void;
  onAfterGetLedgerEntries?: (callCount: number) => void;
  getEntriesCallCount = 0;

  setLive(key: string, liveUntilLedgerSeq: number): void {
    this.entries.set(key, { key, xdr: 'AAAA', liveUntilLedgerSeq });
  }

  /** Archived: the RPC still returns the entry, with a TTL that has passed. */
  setArchived(key: string): void {
    this.entries.set(key, { key, xdr: 'AAAA', liveUntilLedgerSeq: this.latestLedger - 1 });
  }

  /** Missing: the RPC returns nothing for the key. */
  setMissing(key: string): void {
    this.entries.delete(key);
  }

  async getLedgerEntries(keys: string[]): Promise<GetLedgerEntriesResult> {
    this.getEntriesCallCount += 1;
    const entries: LedgerEntryInfo[] = [];
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (entry) entries.push({ ...entry });
    }
    this.onAfterGetLedgerEntries?.(this.getEntriesCallCount);
    return { latestLedger: this.latestLedger, entries };
  }

  async getAccount(publicKey: string): Promise<KeeperAccountInfo | null> {
    if (!this.account || this.account.accountId !== publicKey) return null;
    return { ...this.account };
  }

  async simulateTransaction(tx: StellarSdk.Transaction): Promise<SimulateTxResult> {
    this.onBeforeSimulate?.(tx);
    return {
      ok: true,
      minResourceFee: this.minResourceFee,
    };
  }

  async sendTransaction(tx: StellarSdk.Transaction): Promise<SendTxResult> {
    if (this.failNextSends > 0) {
      this.failNextSends -= 1;
      return { status: 'TRY_AGAIN_LATER', hash: tx.hash().toString('hex') };
    }
    if (this.sendStatusOverride) {
      return { status: this.sendStatusOverride, hash: tx.hash().toString('hex') };
    }

    const op = tx.operations[0] as any;
    const sorobanData = tx.toEnvelope().v1().tx().ext().sorobanData();
    const footprint = sorobanData.resources().footprint();
    const readOnlyKeys = footprint.readOnly().map((k) => k.toXDR('base64'));
    const readWriteKeys = footprint.readWrite().map((k) => k.toXDR('base64'));

    this.sentTransactions.push({
      tx,
      opType: op.type,
      readOnlyKeys,
      readWriteKeys,
      extendTo: op.extendTo,
    });

    // Advance account sequence and deduct fee
    if (this.account) {
      this.account.sequence = (BigInt(this.account.sequence) + 1n).toString();
      const fee = BigInt(tx.fee);
      this.account.balanceStroops =
        this.account.balanceStroops > fee ? this.account.balanceStroops - fee : 0n;
    }

    // Mutate fake ledger state
    if (op.type === 'restoreFootprint') {
      for (const k of readWriteKeys) {
        this.setLive(k, this.latestLedger + 1_000);
      }
    } else if (op.type === 'extendFootprintTtl') {
      const target = this.latestLedger + Number(op.extendTo ?? 100_000);
      for (const k of readOnlyKeys) {
        const cur = this.entries.get(k)?.liveUntilLedgerSeq ?? 0;
        this.setLive(k, Math.max(cur, target));
      }
    }

    return { status: 'PENDING', hash: tx.hash().toString('hex') };
  }

  async getTransaction(_hash: string): Promise<GetTxResult> {
    return {
      status: this.getTxStatusOverride ?? 'SUCCESS',
      ledger: this.latestLedger,
    };
  }
}

describe('TtlKeeper service (#1238)', () => {
  beforeEach(() => {
    memoryStorage.clear();
    clearRateLimitStore();
    resetConfigForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetConfigForTests();
  });

  it('is completely inert when KEEPER_SECRET_KEY is absent', async () => {
    const rpc = new FakeSorobanRpc();
    const getEntriesSpy = vi.spyOn(rpc, 'getLedgerEntries');
    createAnchoredInvoice(1);

    const keeper = new TtlKeeper({
      rpc,
      store: invoiceService,
      contractId: CONTRACT_ID,
      keeperSecretKey: undefined,
    });

    expect(keeper.isEnabled()).toBe(false);
    const result = await keeper.runPass();
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('keeper_disabled');
    expect(getEntriesSpy).not.toHaveBeenCalled();
    expect(rpc.sentTransactions).toHaveLength(0);
  });

  it('extends expiring entries in batches covering multiple keys in one read-only footprint', async () => {
    const rpc = new FakeSorobanRpc();
    rpc.setLive(INSTANCE_KEY_XDR, rpc.latestLedger + 1_000_000);

    const invoices = [1, 2, 3, 4, 5].map((i) => createAnchoredInvoice(i));
    for (const inv of invoices) {
      const key = buildAnchorLedgerKeyXdr(CONTRACT_ID, inv.sellerPublicKey, inv.id);
      // All within margin of 50_000 ledgers
      rpc.setLive(key, rpc.latestLedger + 10_000);
    }

    const keeper = new TtlKeeper({
      rpc,
      store: invoiceService,
      contractId: CONTRACT_ID,
      keeperSecretKey: KEEPER_KEYPAIR.secret(),
      marginLedgers: 50_000,
      extendToLedgers: 500_000,
      batchSize: 3,
      sleep: async () => {},
    });

    const res = await keeper.runPass();
    expect(res.skipped).toBe(false);
    expect(res.reason).toBe('completed');
    expect(res.scanned).toBe(5);
    expect(res.extended).toBe(5);
    // 5 entries with batchSize 3 => 2 extend transactions (3 keys + 2 keys)
    expect(rpc.sentTransactions).toHaveLength(2);
    expect(rpc.sentTransactions[0].opType).toBe('extendFootprintTtl');
    expect(rpc.sentTransactions[0].readOnlyKeys).toHaveLength(3);
    expect(rpc.sentTransactions[1].readOnlyKeys).toHaveLength(2);
    expect(res.submissions).toHaveLength(2);
    expect(res.submissions.every((s) => s.status === 'success' && s.txHash.length === 64)).toBe(true);

    // Every invoice has its tracked ledger key, updated liveUntilLedger, and approximate expiry stored
    for (const inv of invoices) {
      const stored = memoryStorage.getInvoiceById(inv.id)!;
      expect(stored.anchorLedgerKey).toBe(
        buildAnchorLedgerKeyXdr(CONTRACT_ID, inv.sellerPublicKey, inv.id),
      );
      expect(stored.anchorLiveUntilLedger).toBe(rpc.latestLedger + 500_000);
      expect(stored.anchorExpiresAt).toBeInstanceOf(Date);
    }
  });

  it('detects archived anchor and contract instance entries, restores them first, then extends', async () => {
    const rpc = new FakeSorobanRpc();
    // Both contract instance AND invoice anchor are archived
    rpc.setArchived(INSTANCE_KEY_XDR);
    const inv = createAnchoredInvoice(1);
    const anchorKey = buildAnchorLedgerKeyXdr(CONTRACT_ID, inv.sellerPublicKey, inv.id);
    rpc.setArchived(anchorKey);

    const keeper = new TtlKeeper({
      rpc,
      store: invoiceService,
      contractId: CONTRACT_ID,
      keeperSecretKey: KEEPER_KEYPAIR.secret(),
      marginLedgers: 50_000,
      extendToLedgers: 500_000,
      batchSize: 10,
      sleep: async () => {},
    });

    const res = await keeper.runPass();
    expect(res.reason).toBe('completed');
    expect(res.restored).toBe(1);
    expect(res.extended).toBe(1);

    // First tx restores BOTH contract instance and anchor entry in readWrite footprint
    expect(rpc.sentTransactions).toHaveLength(2);
    expect(rpc.sentTransactions[0].opType).toBe('restoreFootprint');
    expect(rpc.sentTransactions[0].readWriteKeys).toContain(INSTANCE_KEY_XDR);
    expect(rpc.sentTransactions[0].readWriteKeys).toContain(anchorKey);

    // Second tx extends BOTH in readOnly footprint
    expect(rpc.sentTransactions[1].opType).toBe('extendFootprintTtl');
    expect(rpc.sentTransactions[1].readOnlyKeys).toContain(INSTANCE_KEY_XDR);
    expect(rpc.sentTransactions[1].readOnlyKeys).toContain(anchorKey);

    const stored = memoryStorage.getInvoiceById(inv.id)!;
    expect(stored.anchorLiveUntilLedger).toBe(rpc.latestLedger + 500_000);
  });

  it('stops with logged reason when per-run or per-day budget caps are reached', async () => {
    const rpc = new FakeSorobanRpc();
    rpc.setLive(INSTANCE_KEY_XDR, rpc.latestLedger + 1_000_000);
    rpc.minResourceFee = 50_000n; // total tx fee = 50,100 stroops

    const invoices = [1, 2, 3].map((i) => createAnchoredInvoice(i));
    for (const inv of invoices) {
      rpc.setLive(
        buildAnchorLedgerKeyXdr(CONTRACT_ID, inv.sellerPublicKey, inv.id),
        rpc.latestLedger + 10_000,
      );
    }

    // Per-run budget allows only 1 batch (50,100 <= 80,000, but 2nd batch exceeds 80,000)
    const keeper = new TtlKeeper({
      rpc,
      store: invoiceService,
      contractId: CONTRACT_ID,
      keeperSecretKey: KEEPER_KEYPAIR.secret(),
      marginLedgers: 50_000,
      extendToLedgers: 500_000,
      batchSize: 1,
      runBudgetStroops: 80_000n,
      dailyBudgetStroops: 110_000n,
      sleep: async () => {},
    });

    const pass1 = await keeper.runPass();
    expect(pass1.reason).toBe('run_budget_reached');
    expect(pass1.extended).toBe(1);

    // Second pass can afford 1 more batch before hitting daily budget (50,100 + 50,100 = 100,200 <= 110,000; 3rd exceeds)
    const pass2 = await keeper.runPass();
    expect(pass2.reason).toBe('daily_budget_reached');
    expect(pass2.extended).toBe(1);
  });

  it('stops cleanly when the keeper account is unfunded or runs out of balance mid-run', async () => {
    const rpc = new FakeSorobanRpc();
    rpc.setLive(INSTANCE_KEY_XDR, rpc.latestLedger + 1_000_000);
    const inv1 = createAnchoredInvoice(1);
    const inv2 = createAnchoredInvoice(2);
    rpc.setLive(buildAnchorLedgerKeyXdr(CONTRACT_ID, inv1.sellerPublicKey, inv1.id), rpc.latestLedger + 10_000);
    rpc.setLive(buildAnchorLedgerKeyXdr(CONTRACT_ID, inv2.sellerPublicKey, inv2.id), rpc.latestLedger + 10_000);

    // Case 1: unfunded
    rpc.account = null;
    const keeper = new TtlKeeper({
      rpc,
      store: invoiceService,
      contractId: CONTRACT_ID,
      keeperSecretKey: KEEPER_KEYPAIR.secret(),
      marginLedgers: 50_000,
      extendToLedgers: 500_000,
      batchSize: 1,
      sleep: async () => {},
    });
    const unfundedRes = await keeper.runPass();
    expect(unfundedRes.reason).toBe('keeper_unfunded');
    expect(rpc.sentTransactions).toHaveLength(0);

    // Case 2: balance runs out after first batch
    rpc.account = {
      accountId: KEEPER_KEYPAIR.publicKey(),
      sequence: '10',
      balanceStroops: KEEPER_MIN_BALANCE_STROOPS + 60_000n,
    };
    rpc.minResourceFee = 50_000n;
    const lowBalRes = await keeper.runPass();
    expect(lowBalRes.reason).toBe('keeper_low_balance');
    expect(lowBalRes.extended).toBe(1);
  });

  it('skips entries already extended by a third party between scan and submit', async () => {
    const rpc = new FakeSorobanRpc();
    rpc.setLive(INSTANCE_KEY_XDR, rpc.latestLedger + 1_000_000);
    const inv = createAnchoredInvoice(1);
    const key = buildAnchorLedgerKeyXdr(CONTRACT_ID, inv.sellerPublicKey, inv.id);
    rpc.setLive(key, rpc.latestLedger + 5_000);

    // After the initial scan (call 1), simulate a third party extending the entry
    rpc.onAfterGetLedgerEntries = (count) => {
      if (count === 1) {
        rpc.setLive(key, rpc.latestLedger + 900_000);
      }
    };

    const keeper = new TtlKeeper({
      rpc,
      store: invoiceService,
      contractId: CONTRACT_ID,
      keeperSecretKey: KEEPER_KEYPAIR.secret(),
      marginLedgers: 50_000,
      extendToLedgers: 500_000,
      sleep: async () => {},
    });

    const res = await keeper.runPass();
    expect(res.reason).toBe('completed');
    expect(res.extended).toBe(0);
    expect(res.skippedThirdParty).toBe(1);
    expect(rpc.sentTransactions).toHaveLength(0);
    expect(memoryStorage.getInvoiceById(inv.id)?.anchorLiveUntilLedger).toBe(rpc.latestLedger + 900_000);
  });

  it('retries failed batches with exponential backoff and never overlaps itself', async () => {
    const rpc = new FakeSorobanRpc();
    rpc.setLive(INSTANCE_KEY_XDR, rpc.latestLedger + 1_000_000);
    const inv = createAnchoredInvoice(1);
    rpc.setLive(
      buildAnchorLedgerKeyXdr(CONTRACT_ID, inv.sellerPublicKey, inv.id),
      rpc.latestLedger + 5_000,
    );
    rpc.failNextSends = 2; // Fail twice, succeed on 3rd attempt

    const delays: number[] = [];
    const keeper = new TtlKeeper({
      rpc,
      store: invoiceService,
      contractId: CONTRACT_ID,
      keeperSecretKey: KEEPER_KEYPAIR.secret(),
      marginLedgers: 50_000,
      extendToLedgers: 500_000,
      maxRetries: 3,
      retryBaseDelayMs: 250,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    // Verify non-overlap: launch a second runPass while the first is paused inside sleep
    let overlapResult: Awaited<ReturnType<TtlKeeper['runPass']>> | undefined;
    let triggeredOverlap = false;
    const keeperOverlap = new TtlKeeper({
      rpc,
      store: invoiceService,
      contractId: CONTRACT_ID,
      keeperSecretKey: KEEPER_KEYPAIR.secret(),
      marginLedgers: 50_000,
      extendToLedgers: 500_000,
      maxRetries: 3,
      retryBaseDelayMs: 250,
      sleep: async (ms) => {
        delays.push(ms);
        if (!triggeredOverlap) {
          triggeredOverlap = true;
          overlapResult = await keeperOverlap.runPass();
        }
      },
    });

    const res = await keeperOverlap.runPass();
    expect(overlapResult?.skipped).toBe(true);
    expect(overlapResult?.reason).toBe('already_running');
    expect(res.reason).toBe('completed');
    expect(res.extended).toBe(1);
    // Exponential backoff: 250ms before attempt 2, 500ms before attempt 3
    expect(delays).toEqual([250, 500]);
    expect(keeperOverlap.getSubmissions().some((s) => s.status === 'failed')).toBe(true);
    expect(keeperOverlap.getSubmissions().some((s) => s.status === 'success')).toBe(true);
    void keeper;
  });

  it('exposes anchor.liveUntilLedger and anchor.approximateExpiresAt on GET /api/invoices/:id and DTO', async () => {
    const inv = createAnchoredInvoice(42);
    const liveUntil = 250_000;
    const approx = estimateExpiryDate(liveUntil, 100_000, Date.UTC(2026, 5, 1, 0, 0, 0));
    const key = buildAnchorLedgerKeyXdr(CONTRACT_ID, inv.sellerPublicKey, inv.id);

    memoryStorage.updateInvoice(inv.id, {
      anchorLedgerKey: key,
      anchorLiveUntilLedger: liveUntil,
      anchorExpiresAt: approx,
    });

    const dto = toInvoiceDTO(memoryStorage.getInvoiceById(inv.id)!);
    expect(dto.anchor).toEqual({
      txHash: inv.anchoringTxHash,
      ledgerKey: key,
      liveUntilLedger: liveUntil,
      approximateExpiresAt: approx.toISOString(),
    });

    const res = await request(app).get(`/api/invoices/${inv.id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.anchor).toEqual({
      txHash: inv.anchoringTxHash,
      ledgerKey: key,
      liveUntilLedger: liveUntil,
      approximateExpiresAt: approx.toISOString(),
    });
  });

  it('rate-limits POST /api/anchors/:id/restore and returns restored TTL info', async () => {
    const inv = createAnchoredInvoice(99);
    const restoreSpy = vi.spyOn(ttlKeeper, 'restoreInvoiceAnchor').mockResolvedValue({
      status: 'restored',
      invoiceId: inv.id,
      ledgerKey: buildAnchorLedgerKeyXdr(CONTRACT_ID, inv.sellerPublicKey, inv.id),
      liveUntilLedger: 1_655_200,
      approximateExpiresAt: '2026-09-01T00:00:00.000Z',
      restoreTxHash: '1'.repeat(64),
      extendTxHash: '2'.repeat(64),
    });

    const auth = sellerAuthorization(SELLER_KEYPAIR.publicKey());
    // Default limit is 5 requests per window per invoice + IP
    for (let i = 0; i < 5; i++) {
      const ok = await request(app).post(`/api/anchors/${inv.id}/restore`).set('Authorization', auth);
      expect(ok.status).toBe(200);
      expect(ok.body.data.status).toBe('restored');
      expect(ok.body.data.liveUntilLedger).toBe(1_655_200);
    }

    const limited = await request(app).post(`/api/anchors/${inv.id}/restore`).set('Authorization', auth);
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
    expect(restoreSpy).toHaveBeenCalledTimes(5);
  });

  it('requires the seller session that owns the invoice for POST /api/anchors/:id/restore', async () => {
    const inv = createAnchoredInvoice(98);
    const restoreSpy = vi.spyOn(ttlKeeper, 'restoreInvoiceAnchor');

    const anonymous = await request(app).post(`/api/anchors/${inv.id}/restore`);
    expect(anonymous.status).toBe(401);

    const otherSeller = await request(app)
      .post(`/api/anchors/${inv.id}/restore`)
      .set('Authorization', sellerAuthorization(StellarSdk.Keypair.random().publicKey()));
    expect(otherSeller.status).toBe(404);

    expect(restoreSpy).not.toHaveBeenCalled();
  });

  it('does not submit a restore for an anchor entry the RPC does not return', async () => {
    const rpc = new FakeSorobanRpc();
    rpc.setLive(INSTANCE_KEY_XDR, rpc.latestLedger + 1_000_000);
    const inv = createAnchoredInvoice(7);
    rpc.setMissing(buildAnchorLedgerKeyXdr(CONTRACT_ID, inv.sellerPublicKey, inv.id));

    const keeper = new TtlKeeper({
      rpc,
      store: invoiceService,
      contractId: CONTRACT_ID,
      keeperSecretKey: KEEPER_KEYPAIR.secret(),
      sleep: async () => {},
    });

    await expect(keeper.restoreInvoiceAnchor(inv)).rejects.toMatchObject({
      status: 404,
      code: 'ANCHOR_ENTRY_NOT_FOUND',
    });
    const pass = await keeper.runPass();
    expect(pass.restored).toBe(0);
    expect(rpc.sentTransactions).toHaveLength(0);
  });

  it('counts submitted transactions that fail on chain against the daily budget', async () => {
    const rpc = new FakeSorobanRpc();
    rpc.setLive(INSTANCE_KEY_XDR, rpc.latestLedger + 1_000_000);
    const inv = createAnchoredInvoice(8);
    rpc.setArchived(buildAnchorLedgerKeyXdr(CONTRACT_ID, inv.sellerPublicKey, inv.id));
    rpc.minResourceFee = 50_000n; // total tx fee = 50,100 stroops
    rpc.getTxStatusOverride = 'FAILED';

    const keeper = new TtlKeeper({
      rpc,
      store: invoiceService,
      contractId: CONTRACT_ID,
      keeperSecretKey: KEEPER_KEYPAIR.secret(),
      maxRetries: 3,
      runBudgetStroops: 1_000_000n,
      dailyBudgetStroops: 80_000n,
      sleep: async () => {},
    });

    // The first submission fails on chain but still counts, so the retry is
    // refused by the daily cap instead of being submitted again.
    await expect(keeper.restoreInvoiceAnchor(inv)).rejects.toMatchObject({
      status: 429,
      code: 'DAILY_BUDGET_REACHED',
    });
    expect(rpc.sentTransactions).toHaveLength(1);
    expect((await keeper.getHealthSnapshot()).dailySpentStroops).toBe('50100');
  });

  it('reports keeper balance and next-expiry ledger in health snapshot without leaking the secret key', async () => {
    const rpc = new FakeSorobanRpc();
    const inv1 = createAnchoredInvoice(1);
    const inv2 = createAnchoredInvoice(2);
    memoryStorage.updateInvoice(inv1.id, {
      anchorLiveUntilLedger: 500_000,
      anchorExpiresAt: new Date('2026-08-01T00:00:00.000Z'),
    });
    memoryStorage.updateInvoice(inv2.id, {
      anchorLiveUntilLedger: 300_000,
      anchorExpiresAt: new Date('2026-07-15T00:00:00.000Z'),
    });

    setConfigForTests({
      RECEIPT_ANCHOR_CONTRACT_ID: CONTRACT_ID,
      KEEPER_SECRET_KEY: KEEPER_KEYPAIR.secret(),
    });

    const keeper = new TtlKeeper({
      rpc,
      store: invoiceService,
      contractId: CONTRACT_ID,
      keeperSecretKey: KEEPER_KEYPAIR.secret(),
    });

    const health = await keeper.getHealthSnapshot();
    expect(health.enabled).toBe(true);
    expect(health.accountPublicKey).toBe(KEEPER_KEYPAIR.publicKey());
    expect(health.balanceXlm).toBe('10.0000000');
    expect(health.nextExpiryLedger).toBe(300_000);
    expect(health.nextExpiryApproximateAt).toBe('2026-07-15T00:00:00.000Z');
    expect(JSON.stringify(health)).not.toContain(KEEPER_KEYPAIR.secret());
  });
});
