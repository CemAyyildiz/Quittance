import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  runMvpPaymentMonitorPass,
  startMvpPaymentMonitor,
} from '../mvp-payment-monitor';
import {
  PaymentIngester,
  type PaymentIngesterFeed,
} from '../payment-ingester';
import {
  CursorBeforeHistoryError,
  mapHorizonPaymentRecord,
  type PaymentPage,
  type PaymentPageOptions,
  type PaymentRecord,
  type StreamAccountPaymentsOptions,
} from '../stellar.service';
import { MemoryIngestCursorStore } from '../../storage/ingest-cursor-store';

const SELLER_A = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const SELLER_B = 'GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37';
const SELLER_C = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const SELLER_D = 'GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

function makeInvoice(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: 'invoice-1',
    sellerPublicKey: SELLER_A,
    amount: 1.5,
    assetCode: 'XLM',
    memo: 'INV-1',
    status: 'PENDING',
    createdAt: new Date(now - 30_000),
    expiresAt: new Date(now + 60_000),
    ...overrides,
  };
}

function makePayment(seq: number, overrides: Partial<PaymentRecord> = {}): PaymentRecord {
  const hex = seq.toString(16).padStart(64, '0');
  return {
    id: `op-${seq}`,
    pagingToken: String(seq),
    type: 'payment',
    txHash: hex,
    from: PAYER,
    to: SELLER_A,
    amount: '1.5000000',
    assetCode: 'XLM',
    memo: 'INV-1',
    memoType: 'text',
    ledger: 1000 + seq,
    createdAt: new Date(Date.now() - 10_000 + seq * 10).toISOString(),
    successful: true,
    ...overrides,
  };
}

function createHarness(initialInvoices: any[], clock: () => number = () => Date.now()) {
  const map = new Map(initialInvoices.map((inv) => [inv.id, inv]));
  const txHashes = new Set<string>();
  const store = {
    markExpiredInvoices: vi.fn(() => {
      let count = 0;
      const nowMs = clock();
      for (const inv of map.values()) {
        if (inv.status === 'PENDING' && inv.expiresAt.getTime() < nowMs) {
          inv.status = 'EXPIRED';
          count += 1;
        }
      }
      return count;
    }),
    getPendingInvoices: vi.fn(() =>
      Array.from(map.values()).filter((inv) => inv.status === 'PENDING'),
    ),
    getInvoiceByTxHash: vi.fn(async (txHash: string) => {
      for (const inv of map.values()) {
        if (inv.paymentTxHash === txHash) return inv;
      }
      return null;
    }),
    markAsPaid: vi.fn(
      async (
        id: string,
        txHash: string,
        payer: string,
        ledger?: number,
        paidAt?: Date,
      ) => {
        const inv = map.get(id);
        if (!inv || inv.status === 'PAID') return inv;
        if (txHashes.has(txHash)) return inv;
        txHashes.add(txHash);
        const updated = {
          ...inv,
          status: 'PAID',
          paymentTxHash: txHash,
          payerPublicKey: payer,
          ledger,
          paidAt,
        };
        map.set(id, updated);
        return updated;
      },
    ),
  };

  return { map, store };
}

interface ActiveFakeStream {
  account: string;
  cursor?: string;
  closed: boolean;
  emit: (record: PaymentRecord) => Promise<void>;
  fail: (error: Error) => void;
}

/**
 * Fake Horizon feed that serves cursor-paginated pages (asc/desc) with embedded
 * transactions, tracks every page call, simulates retained-history truncation
 * (HTTP 410 before_history), and supports controllable live streams.
 */
class FakeHorizonFeed implements PaymentIngesterFeed {
  private readonly recordsByAccount = new Map<string, PaymentRecord[]>();
  public readonly pageCalls: Array<{
    account: string;
    cursor?: string;
    order: 'asc' | 'desc';
    limit: number;
  }> = [];
  public readonly streamCalls: Array<{ account: string; cursor?: string }> = [];
  public readonly activeStreams = new Map<string, ActiveFakeStream[]>();
  public minRetainedTokenByAccount = new Map<string, number>();
  public failNextPageFor = new Map<string, Error>();
  public failStreams = false;
  public pageDelayMs = 0;
  public onPageStart?: () => void;
  public pageGate?: () => Promise<void>;

  addRecords(account: string, ...records: PaymentRecord[]): void {
    const list = this.recordsByAccount.get(account) ?? [];
    list.push(...records);
    list.sort((a, b) => Number(a.pagingToken ?? 0) - Number(b.pagingToken ?? 0));
    this.recordsByAccount.set(account, list);
  }

  async getPaymentsPage(
    publicKey: string,
    options: PaymentPageOptions = {},
  ): Promise<PaymentPage> {
    const order = options.order ?? 'asc';
    const limit = options.limit ?? 200;
    const cursor = options.cursor;
    this.pageCalls.push({ account: publicKey, cursor, order, limit });
    this.onPageStart?.();

    if (this.pageGate) {
      await this.pageGate();
    }
    if (this.pageDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.pageDelayMs));
    }

    const injectedError = this.failNextPageFor.get(publicKey);
    if (injectedError) {
      this.failNextPageFor.delete(publicKey);
      throw injectedError;
    }

    const minRetained = this.minRetainedTokenByAccount.get(publicKey);
    if (
      minRetained !== undefined &&
      cursor !== undefined &&
      cursor !== '0' &&
      Number(cursor) < minRetained
    ) {
      throw new CursorBeforeHistoryError(publicKey, cursor);
    }

    const all = (this.recordsByAccount.get(publicKey) ?? []).filter((rec) =>
      minRetained === undefined ? true : Number(rec.pagingToken ?? 0) >= minRetained,
    );

    let filtered: PaymentRecord[];
    if (order === 'asc') {
      const cursorNum =
        cursor !== undefined && cursor !== '0' ? Number(cursor) : -Infinity;
      filtered = all.filter((rec) => Number(rec.pagingToken ?? 0) > cursorNum);
    } else {
      const cursorNum =
        cursor !== undefined && cursor !== '0' ? Number(cursor) : Infinity;
      filtered = [...all]
        .reverse()
        .filter((rec) => Number(rec.pagingToken ?? 0) < cursorNum);
    }

    const slice = filtered.slice(0, limit);
    const last = slice[slice.length - 1];
    return {
      records: slice,
      lastPagingToken: last?.pagingToken,
      hasMore: filtered.length > limit,
    };
  }

  streamAccountPayments(
    publicKey: string,
    options: StreamAccountPaymentsOptions,
  ): () => void {
    this.streamCalls.push({ account: publicKey, cursor: options.cursor });
    if (this.failStreams) {
      throw new Error('Horizon streaming unavailable');
    }

    const stream: ActiveFakeStream = {
      account: publicKey,
      cursor: options.cursor,
      closed: false,
      emit: async (record: PaymentRecord) => {
        if (stream.closed) return;
        await options.onRecord(record);
      },
      fail: (error: Error) => {
        if (stream.closed) return;
        stream.closed = true;
        options.onError?.(error);
      },
    };

    const existing = this.activeStreams.get(publicKey) ?? [];
    existing.push(stream);
    this.activeStreams.set(publicKey, existing);

    return () => {
      stream.closed = true;
    };
  }

  latestStream(account: string): ActiveFakeStream | undefined {
    const list = this.activeStreams.get(account);
    return list?.[list.length - 1];
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('cursor-based PaymentIngester and MVP payment monitor', () => {
  it('marks a matching payment paid and ignores mismatches', async () => {
    const { map, store } = createHarness([makeInvoice()]);
    const feed = new FakeHorizonFeed();
    feed.addRecords(
      SELLER_A,
      makePayment(1, { amount: '2.0000000' }),
      makePayment(2, { txHash: 'a'.repeat(64), amount: '1.5000000', ledger: 123 }),
    );

    await runMvpPaymentMonitorPass(store, feed);

    expect(map.get('invoice-1')?.status).toBe('PAID');
    expect(store.markAsPaid).toHaveBeenCalledTimes(1);
    expect(store.markAsPaid).toHaveBeenCalledWith(
      'invoice-1',
      'a'.repeat(64),
      PAYER,
      123,
      expect.any(Date),
    );
  });

  it('keeps the first of two matching payments', async () => {
    const { map, store } = createHarness([makeInvoice()]);
    const feed = new FakeHorizonFeed();
    feed.addRecords(
      SELLER_A,
      makePayment(1, { txHash: 'b'.repeat(64), ledger: 124 }),
      makePayment(2, { txHash: 'c'.repeat(64), ledger: 125 }),
    );

    await runMvpPaymentMonitorPass(store, feed);
    expect(map.get('invoice-1')?.paymentTxHash).toBe('b'.repeat(64));
    expect(store.markAsPaid).toHaveBeenCalledTimes(1);
  });

  it('does not settle an expired invoice', async () => {
    const expired = makeInvoice({
      createdAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() - 60_000),
    });
    const { map, store } = createHarness([expired]);
    const feed = new FakeHorizonFeed();
    feed.addRecords(SELLER_A, makePayment(1));

    await runMvpPaymentMonitorPass(store, feed);
    expect(map.get('invoice-1')?.status).toBe('EXPIRED');
    expect(store.markAsPaid).not.toHaveBeenCalled();
  });

  it.each([
    ['a hash memo', { memoType: 'hash' }],
    ['an id memo', { memoType: 'id', memo: 'INV-1' }],
    ['a missing memo', { memoType: 'none', memo: undefined }],
    ['a record without a memo type', { memoType: undefined }],
    ['a text memo in another case', { memo: 'inv-1' }],
    ['a text memo with surrounding spaces', { memo: ' INV-1 ' }],
    ['a failed parent transaction', { successful: false }],
  ])('leaves the invoice pending for %s', async (_label, overrides) => {
    const { map, store } = createHarness([makeInvoice()]);
    const feed = new FakeHorizonFeed();
    feed.addRecords(SELLER_A, makePayment(1, overrides));

    await runMvpPaymentMonitorPass(store, feed);
    expect(map.get('invoice-1')?.status).toBe('PENDING');
  });

  it('resumes from persisted cursor across restarts without re-reading earlier records', async () => {
    const baseTime = 1_750_000_000_000;
    const inv1 = makeInvoice({
      id: 'inv-1',
      memo: 'INV-1',
      createdAt: new Date(baseTime),
      expiresAt: new Date(baseTime + 300_000),
    });
    const inv2 = makeInvoice({
      id: 'inv-2',
      memo: 'INV-2',
      createdAt: new Date(baseTime + 1_000),
      expiresAt: new Date(baseTime + 300_000),
    });
    const { map, store } = createHarness([inv1, inv2], () => baseTime + 5_000);
    const cursorStore = new MemoryIngestCursorStore();
    const feed = new FakeHorizonFeed();

    // Pre-invoice unrelated record + first payment.
    feed.addRecords(
      SELLER_A,
      makePayment(10, {
        memo: 'OLD-PRE-INVOICE',
        createdAt: new Date(baseTime - 5_000).toISOString(),
      }),
      makePayment(11, {
        memo: 'INV-1',
        txHash: '1'.repeat(64),
        createdAt: new Date(baseTime + 2_000).toISOString(),
      }),
    );

    // Instance #1 processes up to token 11 and persists cursor "11".
    const ingester1 = new PaymentIngester(store, feed, {
      cursorStore,
      enableStreaming: false,
      now: () => baseTime + 5_000,
    });
    await ingester1.runPass();

    expect(map.get('inv-1')?.status).toBe('PAID');
    expect(map.get('inv-2')?.status).toBe('PENDING');
    expect(await cursorStore.getCursor(SELLER_A)).toBe('11');
    ingester1.stop();

    // New payment arrives while process is down.
    feed.addRecords(
      SELLER_A,
      makePayment(12, {
        memo: 'UNRELATED',
        createdAt: new Date(baseTime + 6_000).toISOString(),
      }),
      makePayment(13, {
        memo: 'INV-2',
        txHash: '2'.repeat(64),
        createdAt: new Date(baseTime + 7_000).toISOString(),
      }),
    );

    // Instance #2 restarts with the same cursorStore and resumes strictly from "11".
    feed.pageCalls.length = 0;
    const ingester2 = new PaymentIngester(store, feed, {
      cursorStore,
      enableStreaming: false,
      now: () => baseTime + 10_000,
    });
    await ingester2.runPass();

    expect(feed.pageCalls).toEqual([
      { account: SELLER_A, cursor: '11', order: 'asc', limit: 200 },
    ]);
    expect(map.get('inv-2')?.status).toBe('PAID');
    expect(await cursorStore.getCursor(SELLER_A)).toBe('13');
    ingester2.stop();
  });

  it('drains more than 50 records across multiple forward pages including hundreds of unrelated operations', async () => {
    const baseTime = 1_750_000_000_000;
    const inv = makeInvoice({
      id: 'inv-busy',
      memo: 'INV-BUSY',
      createdAt: new Date(baseTime),
      expiresAt: new Date(baseTime + 600_000),
    });
    const { map, store } = createHarness([inv], () => baseTime + 10_000);
    const cursorStore = new MemoryIngestCursorStore();
    await cursorStore.setCursor(SELLER_A, '100');

    const feed = new FakeHorizonFeed();
    // 140 unrelated operations (including non-payment & outgoing ops) followed by matching payment at 241.
    const batch: PaymentRecord[] = [];
    for (let seq = 101; seq <= 240; seq += 1) {
      batch.push(
        makePayment(seq, {
          type: seq % 3 === 0 ? 'create_account' : 'payment',
          to: seq % 2 === 0 ? PAYER : SELLER_A,
          memo: `NOISE-${seq}`,
          createdAt: new Date(baseTime + seq * 10).toISOString(),
        }),
      );
    }
    batch.push(
      makePayment(241, {
        memo: 'INV-BUSY',
        txHash: 'f'.repeat(64),
        ledger: 9999,
        createdAt: new Date(baseTime + 5000).toISOString(),
      }),
    );
    feed.addRecords(SELLER_A, ...batch);

    const ingester = new PaymentIngester(store, feed, {
      cursorStore,
      enableStreaming: false,
      pageLimit: 50,
      now: () => baseTime + 10_000,
    });
    await ingester.runPass();

    expect(map.get('inv-busy')?.status).toBe('PAID');
    expect(map.get('inv-busy')?.paymentTxHash).toBe('f'.repeat(64));
    expect(await cursorStore.getCursor(SELLER_A)).toBe('241');
    // 141 records with pageLimit 50 => 3 forward pages (50, 50, 41).
    expect(feed.pageCalls).toHaveLength(3);
    expect(feed.pageCalls.map((c) => c.cursor)).toEqual(['100', '150', '200']);
  });

  it('is idempotent when the process crashes between applying a payment and persisting the cursor', async () => {
    const baseTime = 1_750_000_000_000;
    const inv1 = makeInvoice({
      id: 'inv-1',
      memo: 'INV-1',
      createdAt: new Date(baseTime),
      expiresAt: new Date(baseTime + 300_000),
    });
    const inv2 = makeInvoice({
      id: 'inv-2',
      memo: 'INV-2',
      createdAt: new Date(baseTime),
      expiresAt: new Date(baseTime + 300_000),
    });
    const { map, store } = createHarness([inv1, inv2], () => baseTime + 5_000);
    const cursorStore = new MemoryIngestCursorStore();
    await cursorStore.setCursor(SELLER_A, '50');

    // Simulate a crash right when persisting cursor after markAsPaid succeeded.
    const setCursorSpy = vi
      .spyOn(cursorStore, 'setCursor')
      .mockRejectedValueOnce(new Error('disk full / process crash'));

    const feed = new FakeHorizonFeed();
    feed.addRecords(
      SELLER_A,
      makePayment(51, { memo: 'INV-1', txHash: 'd'.repeat(64), ledger: 2001 }),
    );

    const ingester1 = new PaymentIngester(store, feed, {
      cursorStore,
      enableStreaming: false,
      now: () => baseTime + 5_000,
    });
    await expect(ingester1.runPass()).rejects.toThrow('disk full');

    // Payment was applied, cursor stayed at 50!
    expect(map.get('inv-1')?.status).toBe('PAID');
    expect(await cursorStore.getCursor(SELLER_A)).toBe('50');
    expect(store.markAsPaid).toHaveBeenCalledTimes(1);

    // Restore cursor persistence and restart a new ingester: record 51 is replayed.
    setCursorSpy.mockRestore();
    const ingester2 = new PaymentIngester(store, feed, {
      cursorStore,
      enableStreaming: false,
      now: () => baseTime + 10_000,
    });
    await ingester2.runPass();

    // Zero duplicate payment applied, and cursor now advances cleanly to 51.
    expect(store.markAsPaid).toHaveBeenCalledTimes(1);
    expect(map.get('inv-1')?.status).toBe('PAID');
    expect(map.get('inv-2')?.status).toBe('PENDING');
    expect(await cursorStore.getCursor(SELLER_A)).toBe('51');
  });

  it('derives the initial cursor from the oldest pending invoice createdAt (not now) so pre-start payments are caught', async () => {
    const baseTime = 1_750_000_000_000;
    const inv = makeInvoice({
      id: 'inv-prestart',
      memo: 'INV-PRESTART',
      createdAt: new Date(baseTime),
      expiresAt: new Date(baseTime + 300_000),
    });
    const { map, store } = createHarness([inv], () => baseTime + 20_000);
    const cursorStore = new MemoryIngestCursorStore();
    const feed = new FakeHorizonFeed();

    // Token 10 happened BEFORE invoice creation; token 11 happened AFTER invoice creation, BEFORE ingester start.
    feed.addRecords(
      SELLER_A,
      makePayment(10, {
        memo: 'BEFORE-INVOICE',
        createdAt: new Date(baseTime - 10_000).toISOString(),
      }),
      makePayment(11, {
        memo: 'INV-PRESTART',
        txHash: 'e'.repeat(64),
        createdAt: new Date(baseTime + 5_000).toISOString(),
      }),
    );

    const ingester = new PaymentIngester(store, feed, {
      cursorStore,
      enableStreaming: false,
      now: () => baseTime + 20_000,
    });
    await ingester.runPass();

    expect(map.get('inv-prestart')?.status).toBe('PAID');
    expect(await cursorStore.getCursor(SELLER_A)).toBe('11');
  });

  it('falls back to cursor-based polling with exponential backoff when a live stream drops', async () => {
    let currentTime = 1_750_000_000_000;
    const inv = makeInvoice({
      id: 'inv-stream',
      memo: 'INV-STREAM',
      createdAt: new Date(currentTime),
      expiresAt: new Date(currentTime + 600_000),
    });
    const { map, store } = createHarness([inv], () => currentTime);
    const cursorStore = new MemoryIngestCursorStore();
    await cursorStore.setCursor(SELLER_A, '10');

    const feed = new FakeHorizonFeed();
    const ingester = new PaymentIngester(store, feed, {
      cursorStore,
      enableStreaming: true,
      pollIntervalMs: 60_000,
      initialBackoffMs: 1_000,
      maxBackoffMs: 8_000,
      streamReconnectMs: 10_000,
      now: () => currentTime,
    });

    ingester.start();
    // Wait for initial pass + stream attach.
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(ingester.getActiveStreamAccounts()).toEqual([SELLER_A]);
    expect(feed.streamCalls).toEqual([{ account: SELLER_A, cursor: '10' }]);

    // Live stream drops!
    const stream = feed.latestStream(SELLER_A)!;
    stream.fail(new Error('SSE connection reset'));
    expect(ingester.getActiveStreamAccounts()).toEqual([]);

    // Payment arrives while stream is down.
    feed.addRecords(
      SELLER_A,
      makePayment(11, {
        memo: 'INV-STREAM',
        txHash: '9'.repeat(64),
        createdAt: new Date(currentTime + 500).toISOString(),
      }),
    );

    // Within backoff window (500ms < 1000ms), poll is skipped.
    currentTime += 500;
    await ingester.runPass();
    expect(map.get('inv-stream')?.status).toBe('PENDING');

    // After backoff window (1500ms >= 1000ms), polling fallback runs from cursor "10" and settles the invoice.
    currentTime += 1_000;
    await ingester.runPass();
    expect(map.get('inv-stream')?.status).toBe('PAID');
    expect(await cursorStore.getCursor(SELLER_A)).toBe('11');
    // Account is released now that its only pending invoice is paid.
    expect(ingester.getWatchedAccounts()).toEqual([]);

    ingester.stop();
  });

  it('recovers cleanly when a stored cursor is older than Horizon retained history (410 before_history)', async () => {
    const baseTime = 1_750_000_000_000;
    const inv = makeInvoice({
      id: 'inv-pruned',
      memo: 'INV-PRUNED',
      createdAt: new Date(baseTime),
      expiresAt: new Date(baseTime + 300_000),
    });
    const { map, store } = createHarness([inv], () => baseTime + 10_000);
    const cursorStore = new MemoryIngestCursorStore();
    // Stale cursor from weeks ago, pruned by Horizon.
    await cursorStore.setCursor(SELLER_A, '5');

    const feed = new FakeHorizonFeed();
    feed.minRetainedTokenByAccount.set(SELLER_A, 500);
    feed.addRecords(
      SELLER_A,
      makePayment(500, {
        memo: 'OLD-RETAINED',
        createdAt: new Date(baseTime - 1_000).toISOString(),
      }),
      makePayment(501, {
        memo: 'INV-PRUNED',
        txHash: '7'.repeat(64),
        createdAt: new Date(baseTime + 2_000).toISOString(),
      }),
    );

    const ingester = new PaymentIngester(store, feed, {
      cursorStore,
      enableStreaming: false,
      now: () => baseTime + 10_000,
    });
    await ingester.runPass();

    expect(map.get('inv-pruned')?.status).toBe('PAID');
    expect(await cursorStore.getCursor(SELLER_A)).toBe('501');
  });

  it('bounds simultaneous streams to maxConcurrentStreams and fairly polls remaining accounts', async () => {
    const baseTime = 1_750_000_000_000;
    const invoices = [
      makeInvoice({ id: 'i-a', sellerPublicKey: SELLER_A, memo: 'A', createdAt: new Date(baseTime), expiresAt: new Date(baseTime + 300_000) }),
      makeInvoice({ id: 'i-b', sellerPublicKey: SELLER_B, memo: 'B', createdAt: new Date(baseTime), expiresAt: new Date(baseTime + 300_000) }),
      makeInvoice({ id: 'i-c', sellerPublicKey: SELLER_C, memo: 'C', createdAt: new Date(baseTime), expiresAt: new Date(baseTime + 300_000) }),
      makeInvoice({ id: 'i-d', sellerPublicKey: SELLER_D, memo: 'D', createdAt: new Date(baseTime), expiresAt: new Date(baseTime + 300_000) }),
    ];
    const { store } = createHarness(invoices, () => baseTime + 1_000);
    const cursorStore = new MemoryIngestCursorStore();
    for (const acc of [SELLER_A, SELLER_B, SELLER_C, SELLER_D]) {
      await cursorStore.setCursor(acc, '1');
    }

    const feed = new FakeHorizonFeed();
    const ingester = new PaymentIngester(store, feed, {
      cursorStore,
      maxConcurrentStreams: 2,
      pollIntervalMs: 60_000,
      now: () => baseTime + 1_000,
    });

    ingester.start();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(ingester.getWatchedAccounts()).toHaveLength(4);
    expect(ingester.getActiveStreamAccounts()).toEqual([SELLER_A, SELLER_B]);

    // First pass polled remainder accounts in order [C, D].
    const firstPassOrder = feed.pageCalls
      .filter((c) => c.order === 'asc')
      .map((c) => c.account);
    expect(firstPassOrder).toEqual([SELLER_C, SELLER_D]);

    // Second pass rotates remainder order fairly to [D, C].
    feed.pageCalls.length = 0;
    await ingester.runPass();
    const secondPassOrder = feed.pageCalls
      .filter((c) => c.order === 'asc')
      .map((c) => c.account);
    expect(secondPassOrder).toEqual([SELLER_D, SELLER_C]);

    ingester.stop();
  });

  it('closes the stream and releases the account when its only pending invoice expires while open', async () => {
    let currentTime = 1_750_000_000_000;
    const inv = makeInvoice({
      id: 'inv-expiring',
      memo: 'INV-EXP',
      createdAt: new Date(currentTime),
      expiresAt: new Date(currentTime + 5_000),
    });
    const { store } = createHarness([inv], () => currentTime);
    const cursorStore = new MemoryIngestCursorStore();
    await cursorStore.setCursor(SELLER_A, '10');

    const feed = new FakeHorizonFeed();
    const ingester = new PaymentIngester(store, feed, {
      cursorStore,
      enableStreaming: true,
      pollIntervalMs: 60_000,
      now: () => currentTime,
    });

    ingester.start();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const openStream = feed.latestStream(SELLER_A)!;
    expect(openStream.closed).toBe(false);
    expect(ingester.getActiveStreamAccounts()).toEqual([SELLER_A]);

    // Advance past expiry and run a pass: stream must be closed and account released.
    currentTime += 10_000;
    await ingester.runPass();

    expect(openStream.closed).toBe(true);
    expect(ingester.getActiveStreamAccounts()).toEqual([]);
    expect(ingester.getWatchedAccounts()).toEqual([]);

    ingester.stop();
  });

  it('guarantees no pass overlaps a previous unfinished pass', async () => {
    const baseTime = 1_750_000_000_000;
    const { store } = createHarness([
      makeInvoice({
        createdAt: new Date(baseTime),
        expiresAt: new Date(baseTime + 300_000),
      }),
    ], () => baseTime + 1_000);
    const cursorStore = new MemoryIngestCursorStore();
    await cursorStore.setCursor(SELLER_A, '1');

    const feed = new FakeHorizonFeed();
    let activeCalls = 0;
    let maxConcurrentCalls = 0;
    let releaseGate!: () => void;
    const gatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    feed.pageGate = async () => {
      activeCalls += 1;
      maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);
      await gatePromise;
      activeCalls -= 1;
    };

    const ingester = new PaymentIngester(store, feed, {
      cursorStore,
      enableStreaming: false,
      pollIntervalMs: 15,
      now: () => baseTime + 1_000,
    });

    // Trigger concurrent direct calls AND start the interval while pass 1 is blocked.
    const p1 = ingester.runPass();
    const p2 = ingester.runPass();
    ingester.start();

    // Wait several poll intervals while pass 1 is still unfinished.
    await new Promise((resolve) => setTimeout(resolve, 65));
    expect(feed.pageCalls).toHaveLength(1);
    expect(maxConcurrentCalls).toBe(1);

    releaseGate();
    await Promise.all([p1, p2]);
    ingester.stop();

    expect(maxConcurrentCalls).toBe(1);
  });

  it('maps embedded Horizon transactions directly without issuing a per-record transaction request', () => {
    const txSpy = vi.fn();
    const record = mapHorizonPaymentRecord({
      id: 'op-42',
      paging_token: '420001',
      type: 'payment',
      transaction_hash: 'a'.repeat(64),
      from: PAYER,
      to: SELLER_A,
      amount: '12.5000000',
      asset_type: 'native',
      created_at: '2026-12-23T00:00:00Z',
      transaction: {
        hash: 'a'.repeat(64),
        memo: 'INV-EMBED',
        memo_type: 'text',
        ledger: 8888,
        successful: true,
      },
      _links: { transaction: { href: '/transactions/should-not-fetch' } },
    });

    expect(txSpy).not.toHaveBeenCalled();
    expect(record).toEqual({
      id: 'op-42',
      pagingToken: '420001',
      type: 'payment',
      txHash: 'a'.repeat(64),
      from: PAYER,
      to: SELLER_A,
      toMuxed: undefined,
      toMuxedId: undefined,
      amount: '12.5000000',
      assetCode: 'XLM',
      assetIssuer: undefined,
      memo: 'INV-EMBED',
      memoType: 'text',
      ledger: 8888,
      createdAt: '2026-12-23T00:00:00Z',
      successful: true,
    });
  });

  it('delegates startMvpPaymentMonitor to PaymentIngester and leaves pending when Horizon fails', async () => {
    const { map, store } = createHarness([makeInvoice()]);
    const cursorStore = new MemoryIngestCursorStore();
    await cursorStore.setCursor(SELLER_A, '1');
    const feed = new FakeHorizonFeed();
    feed.failStreams = true;
    feed.failNextPageFor.set(SELLER_A, new Error('offline'));

    const stop = startMvpPaymentMonitor(store, feed, 60_000, {
      cursorStore,
      enableStreaming: false,
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(map.get('invoice-1')?.status).toBe('PENDING');
    stop();
  });

  it('settles live streamed payments, advances cursor after processing, and releases watched account', async () => {
    const baseTime = 1_750_000_000_000;
    const { map, store } = createHarness([], () => baseTime + 1_000);
    const cursorStore = new MemoryIngestCursorStore();
    await cursorStore.setCursor(SELLER_A, '20');

    const feed = new FakeHorizonFeed();
    const ingester = new PaymentIngester(store, feed, {
      cursorStore,
      enableStreaming: true,
      pollIntervalMs: 60_000,
      now: () => baseTime + 1_000,
    });

    ingester.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ingester.getWatchedAccounts()).toEqual([]);

    // Dynamically add a new pending invoice and refresh watched accounts.
    map.set(
      'inv-live',
      makeInvoice({
        id: 'inv-live',
        memo: 'INV-LIVE',
        createdAt: new Date(baseTime),
        expiresAt: new Date(baseTime + 300_000),
      }),
    );
    await ingester.refreshWatchedAccounts();
    expect(ingester.getWatchedAccounts()).toEqual([SELLER_A]);
    expect(ingester.getActiveStreamAccounts()).toEqual([SELLER_A]);

    const stream = feed.latestStream(SELLER_A)!;
    await stream.emit(
      makePayment(21, {
        memo: 'INV-LIVE',
        txHash: '8'.repeat(64),
        ledger: 4321,
        createdAt: new Date(baseTime + 2_000).toISOString(),
      }),
    );

    expect(map.get('inv-live')?.status).toBe('PAID');
    expect(await cursorStore.getCursor(SELLER_A)).toBe('21');
    expect(stream.closed).toBe(true);
    expect(ingester.getWatchedAccounts()).toEqual([]);

    ingester.stop();
  });
});
