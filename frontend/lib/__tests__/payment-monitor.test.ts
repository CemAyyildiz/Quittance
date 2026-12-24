/**
 * Payment streaming (issue #1260): the shared AccountStreamManager and the
 * three APIs built on it (PaymentMonitor, streamInvoicePayments,
 * streamPayments), driven by a controllable fake Horizon stream.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../explorerUrl', () => ({
  explorerTxUrl: vi.fn((hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`),
}));

import {
  AccountStreamManager,
  createHorizonPaymentSource,
  getSharedAccountStreamManager,
  replaceSharedAccountStreamManager,
  type HorizonPaymentRecord,
  type PaymentStreamSource,
  type StreamHandlers,
  type TransactionMemo,
} from '../account-stream-manager';
import { paymentMonitor, streamInvoicePayments } from '../payment-monitor';
import { streamPayments } from '../stellar';
import { toast } from 'sonner';

const SELLER = 'GSELLER';
const PAYER = 'GPAYER';
const OTHER = 'GOTHER';

interface OpenStream {
  account: string;
  cursor: string;
  handlers: StreamHandlers;
  closed: boolean;
}

/** A Horizon stand-in whose streams the test opens, feeds and breaks. */
class FakeSource implements PaymentStreamSource {
  streams: OpenStream[] = [];
  memos = new Map<string, string>();
  loadTransaction = vi.fn(async (hash: string): Promise<TransactionMemo> => ({
    memo: this.memos.get(hash),
    memo_type: 'text',
  }));
  checkCursor = vi.fn(async (): Promise<'ok' | 'rejected' | 'unknown'> => 'ok');

  open(account: string, cursor: string, handlers: StreamHandlers) {
    const stream: OpenStream = { account, cursor, handlers, closed: false };
    this.streams.push(stream);
    return () => {
      stream.closed = true;
    };
  }

  /** Newest open stream for an account. */
  live(account = SELLER): OpenStream {
    const open = this.streams.filter((s) => s.account === account && !s.closed);
    if (open.length !== 1) throw new Error(`expected one open stream for ${account}, got ${open.length}`);
    return open[0];
  }

  openCount(account = SELLER): number {
    return this.streams.filter((s) => s.account === account && !s.closed).length;
  }
}

function record(n: number, overrides: Partial<HorizonPaymentRecord> = {}): HorizonPaymentRecord {
  return {
    id: `op-${n}`,
    paging_token: String(n * 4096),
    type: 'payment',
    transaction_hash: `tx-${n}`,
    created_at: '2026-12-22T00:00:00Z',
    from: PAYER,
    to: SELLER,
    amount: '10.0000000',
    asset_type: 'native',
    transaction: { memo: 'INV-1', memo_type: 'text' },
    ...overrides,
  };
}

/** Let queued deliveries (and their awaited memo lookups) finish. */
async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

let source: FakeSource;
let manager: AccountStreamManager;
let visibility: DocumentVisibilityState = 'visible';

function setVisibility(state: DocumentVisibilityState) {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
}

function makeManager(options: Partial<ConstructorParameters<typeof AccountStreamManager>[0]> = {}) {
  source = new FakeSource();
  manager = new AccountStreamManager({
    source,
    baseDelayMs: 1000,
    maxDelayMs: 30_000,
    hiddenGraceMs: 30_000,
    random: () => 0.5,
    ...options,
  });
  replaceSharedAccountStreamManager(manager);
  return manager;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  makeManager();
});

afterEach(() => {
  paymentMonitor.stopAll();
  replaceSharedAccountStreamManager(undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AccountStreamManager: sharing', () => {
  it('opens one stream per account, reference-counted, and closes it after the last subscriber', () => {
    const a = manager.subscribe(SELLER, { onPayment: vi.fn() });
    const b = manager.subscribe(SELLER, { onPayment: vi.fn() });
    const c = manager.subscribe(OTHER, { onPayment: vi.fn() });

    expect(source.streams).toHaveLength(2);
    expect(manager.subscriberCount(SELLER)).toBe(2);

    a();
    a(); // idempotent
    expect(source.openCount()).toBe(1);
    b();
    expect(source.openCount()).toBe(0);
    expect(manager.getState(SELLER)).toBe('idle');
    expect(source.openCount(OTHER)).toBe(1);
    c();
    expect(manager.activeAccounts).toBe(0);
  });

  it('starts from now and asks for the transaction to be embedded', () => {
    manager.subscribe(SELLER, { onPayment: vi.fn() });
    expect(source.live().cursor).toBe('now');
  });

  it('gives two subscribers with different filters only what each asked for', async () => {
    const invoiceA = vi.fn();
    const invoiceB = vi.fn();
    const outgoing = vi.fn();
    const usdc = vi.fn();
    manager.subscribe(SELLER, { filter: { direction: 'incoming', memo: 'INV-A' }, onPayment: invoiceA });
    manager.subscribe(SELLER, { filter: { direction: 'incoming', memo: 'INV-B' }, onPayment: invoiceB });
    manager.subscribe(SELLER, { filter: { direction: 'outgoing' }, onPayment: outgoing });
    manager.subscribe(SELLER, { filter: { assetCode: 'USDC', assetIssuer: 'GISSUER' }, onPayment: usdc });

    const s = source.live();
    s.handlers.onopen();
    s.handlers.onmessage(record(1, { transaction: { memo: 'INV-A', memo_type: 'text' } }));
    s.handlers.onmessage(record(2, { transaction: { memo: 'INV-B', memo_type: 'text' } }));
    s.handlers.onmessage(record(3, { from: SELLER, to: PAYER }));
    s.handlers.onmessage(
      record(4, { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: 'GISSUER' }),
    );
    await flush();

    expect(invoiceA.mock.calls.map(([e]) => e.hash)).toEqual(['tx-1']);
    expect(invoiceB.mock.calls.map(([e]) => e.hash)).toEqual(['tx-2']);
    expect(outgoing.mock.calls.map(([e]) => e.hash)).toEqual(['tx-3']);
    expect(usdc.mock.calls.map(([e]) => e.hash)).toEqual(['tx-4']);
    expect(invoiceA.mock.calls[0][0]).toMatchObject({
      direction: 'incoming',
      memo: 'INV-A',
      assetCode: 'XLM',
      amount: '10.0000000',
      from: PAYER,
      to: SELLER,
    });
  });
});

describe('AccountStreamManager: resuming', () => {
  it('resumes from the last delivered record, without loss or duplicates', async () => {
    const received = vi.fn();
    manager.subscribe(SELLER, { onPayment: received });
    const first = source.live();
    first.handlers.onopen();
    first.handlers.onmessage(record(1));
    first.handlers.onmessage(record(2));
    await flush();
    first.handlers.onerror(new Error('network'));
    expect(first.closed).toBe(true);

    // Payment 3 lands while disconnected.
    await vi.advanceTimersByTimeAsync(1000);
    const second = source.live();
    expect(second.cursor).toBe(String(2 * 4096));
    // A resend of an already delivered record is dropped.
    second.handlers.onopen();
    second.handlers.onmessage(record(2));
    second.handlers.onmessage(record(3));
    await flush();

    expect(received.mock.calls.map(([e]) => e.hash)).toEqual(['tx-1', 'tx-2', 'tx-3']);
    expect(manager.getCursor(SELLER)).toBe(String(3 * 4096));
  });

  it('keeps every subscriber across a reconnect', async () => {
    const a = vi.fn();
    const b = vi.fn();
    manager.subscribe(SELLER, { onPayment: a });
    manager.subscribe(SELLER, { onPayment: b });
    source.live().handlers.onerror(new Error('drop'));
    await vi.advanceTimersByTimeAsync(1000);
    source.live().handlers.onmessage(record(7));
    await flush();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('backs off exponentially with jitter, capped, and resets once live', async () => {
    makeManager({ baseDelayMs: 1000, maxDelayMs: 8000, random: () => 0 });
    manager.subscribe(SELLER, { onPayment: vi.fn() });
    // random 0 → half the ceiling: 500, 1000, 2000, 4000, 4000 (cap 8000)
    const expected = [500, 1000, 2000, 4000, 4000];
    for (const delay of expected) {
      const before = source.streams.length;
      source.live().handlers.onerror(new Error('down'));
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(source.streams.length).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(source.streams.length).toBe(before + 1);
    }
    source.live().handlers.onopen();
    source.live().handlers.onerror(new Error('down again'));
    await vi.advanceTimersByTimeAsync(500);
    expect(source.openCount()).toBe(1);
  });

  it('applies jitter between half and all of the ceiling', async () => {
    makeManager({ baseDelayMs: 1000, random: () => 1 });
    manager.subscribe(SELLER, { onPayment: vi.fn() });
    const before = source.streams.length;
    source.live().handlers.onerror(new Error('down'));
    await vi.advanceTimersByTimeAsync(999);
    expect(source.streams.length).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(source.streams.length).toBe(before + 1);
  });

  it('restarts from now and reports a gap when Horizon rejects the stored token', async () => {
    const onGap = vi.fn();
    const received = vi.fn();
    manager.subscribe(SELLER, { onPayment: received, onGap });
    source.live().handlers.onmessage(record(1));
    await flush();
    source.checkCursor.mockResolvedValue('rejected');

    for (let i = 0; i < 3; i += 1) {
      source.live().handlers.onerror(new Error('400'));
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(source.checkCursor).toHaveBeenCalledWith(SELLER, String(4096));
    expect(onGap).toHaveBeenCalledWith('cursor-rejected');
    expect(source.live().cursor).toBe('now');
  });

  it('keeps the stored token when Horizon still accepts it', async () => {
    manager.subscribe(SELLER, { onPayment: vi.fn(), onGap: vi.fn() });
    source.live().handlers.onmessage(record(1));
    await flush();
    for (let i = 0; i < 3; i += 1) {
      source.live().handlers.onerror(new Error('blip'));
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(source.checkCursor).toHaveBeenCalled();
    expect(source.live().cursor).toBe(String(4096));
  });
});

describe('AccountStreamManager: state, pausing', () => {
  it('reports connecting, live, retrying and paused', async () => {
    const states: string[] = [];
    manager.subscribe(SELLER, { onPayment: vi.fn(), onStateChange: (s) => states.push(s) });
    source.live().handlers.onopen();
    source.live().handlers.onerror(new Error('x'));
    await vi.advanceTimersByTimeAsync(1000);
    source.live().handlers.onopen();
    window.dispatchEvent(new Event('offline'));
    expect(states).toEqual(['connecting', 'live', 'retrying', 'connecting', 'live', 'paused']);
  });

  it('tells a late subscriber the current state', () => {
    manager.subscribe(SELLER, { onPayment: vi.fn() });
    source.live().handlers.onopen();
    const onStateChange = vi.fn();
    manager.subscribe(SELLER, { onPayment: vi.fn(), onStateChange });
    expect(onStateChange).toHaveBeenCalledWith('live');
  });

  it('pauses a hidden tab after the grace period and resumes from the token', async () => {
    const received = vi.fn();
    manager.subscribe(SELLER, { onPayment: received });
    source.live().handlers.onopen();
    source.live().handlers.onmessage(record(1));
    await flush();

    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(source.openCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(source.openCount()).toBe(0);
    expect(manager.getState(SELLER)).toBe('paused');

    // An hour hidden: nothing reopens.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(source.openCount()).toBe(0);

    setVisibility('visible');
    expect(source.live().cursor).toBe(String(4096));
    source.live().handlers.onmessage(record(2));
    await flush();
    expect(received).toHaveBeenCalledTimes(2);
  });

  it('does not retry while paused', async () => {
    manager.subscribe(SELLER, { onPayment: vi.fn() });
    source.live().handlers.onerror(new Error('x'));
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(30_000);
    const opened = source.streams.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(source.streams.length).toBe(opened);
    expect(manager.getState(SELLER)).toBe('paused');
  });

  it('pauses offline and reconnects online', () => {
    manager.subscribe(SELLER, { onPayment: vi.fn() });
    window.dispatchEvent(new Event('offline'));
    expect(source.openCount()).toBe(0);
    expect(manager.getState(SELLER)).toBe('paused');
    window.dispatchEvent(new Event('online'));
    expect(source.openCount()).toBe(1);
  });
});

describe('AccountStreamManager: subscribers', () => {
  it('isolates a throwing subscriber from the others and from the stream', async () => {
    const good = vi.fn();
    manager.subscribe(SELLER, {
      onPayment: () => {
        throw new Error('bad subscriber');
      },
    });
    manager.subscribe(SELLER, { onPayment: good });
    source.live().handlers.onmessage(record(1));
    source.live().handlers.onmessage(record(2));
    await flush();
    expect(good).toHaveBeenCalledTimes(2);
    expect(source.openCount()).toBe(1);
  });

  it('lets a subscriber unsubscribe inside its own callback', async () => {
    const others = vi.fn();
    let calls = 0;
    const unsubscribe = manager.subscribe(SELLER, {
      onPayment: () => {
        calls += 1;
        unsubscribe();
      },
    });
    manager.subscribe(SELLER, { onPayment: others });
    source.live().handlers.onmessage(record(1));
    source.live().handlers.onmessage(record(2));
    await flush();
    expect(calls).toBe(1);
    expect(others).toHaveBeenCalledTimes(2);
  });

  it('closes the stream when the last subscriber leaves from its callback', async () => {
    const unsubscribe = manager.subscribe(SELLER, { onPayment: () => unsubscribe() });
    source.live().handlers.onmessage(record(1));
    await flush();
    expect(source.openCount()).toBe(0);
    expect(manager.activeAccounts).toBe(0);
  });
});

describe('AccountStreamManager: transactions', () => {
  it('uses the embedded transaction without a lookup', async () => {
    manager.subscribe(SELLER, { onPayment: vi.fn() });
    source.live().handlers.onmessage(record(1));
    await flush();
    expect(source.loadTransaction).not.toHaveBeenCalled();
  });

  it('accepts the SDK-style transaction_attr embed', async () => {
    const received = vi.fn();
    manager.subscribe(SELLER, { onPayment: received });
    source.live().handlers.onmessage(
      record(1, { transaction: undefined, transaction_attr: { memo: 'ATTR', memo_type: 'text' } }),
    );
    await flush();
    expect(received.mock.calls[0][0].memo).toBe('ATTR');
    expect(source.loadTransaction).not.toHaveBeenCalled();
  });

  it('falls back to one cached lookup per hash when the embed is missing', async () => {
    const received = vi.fn();
    source.memos.set('tx-shared', 'INV-9');
    manager.subscribe(SELLER, { filter: { memo: 'INV-9' }, onPayment: received });
    // Two operations of one transaction.
    source.live().handlers.onmessage(record(1, { transaction: undefined, transaction_hash: 'tx-shared' }));
    source.live().handlers.onmessage(record(2, { transaction: undefined, transaction_hash: 'tx-shared' }));
    await flush();
    expect(source.loadTransaction).toHaveBeenCalledTimes(1);
    expect(received).toHaveBeenCalledTimes(2);
  });

  it('still delivers (without a memo) when the lookup fails, and retries it next time', async () => {
    const received = vi.fn();
    manager.subscribe(SELLER, { onPayment: received });
    source.loadTransaction.mockRejectedValueOnce(new Error('404'));
    source.live().handlers.onmessage(record(1, { transaction: undefined, transaction_hash: 'tx-x' }));
    await flush();
    expect(received.mock.calls[0][0].memo).toBeUndefined();
    source.live().handlers.onmessage(record(2, { transaction: undefined, transaction_hash: 'tx-x' }));
    await flush();
    expect(source.loadTransaction).toHaveBeenCalledTimes(2);
  });

  it('delivers in order even when an earlier record waits on a lookup', async () => {
    const received = vi.fn();
    let release!: (memo: TransactionMemo) => void;
    source.loadTransaction.mockImplementationOnce(
      () => new Promise((resolve) => (release = resolve)),
    );
    manager.subscribe(SELLER, { onPayment: received });
    source.live().handlers.onmessage(record(1, { transaction: undefined }));
    source.live().handlers.onmessage(record(2));
    await flush();
    expect(received).not.toHaveBeenCalled();
    release({ memo: 'X', memo_type: 'text' });
    await flush();
    expect(received.mock.calls.map(([e]) => e.hash)).toEqual(['tx-1', 'tx-2']);
  });
});

describe('AccountStreamManager: bounded memory', () => {
  it('bounds the transaction cache and the de-duplication ids', async () => {
    makeManager({ maxCachedTransactions: 10, maxRecentIds: 20 });
    manager.subscribe(SELLER, { onPayment: vi.fn() });
    for (let n = 1; n <= 500; n += 1) {
      source.live().handlers.onmessage(record(n, { transaction: undefined }));
      if (n % 50 === 0) await flush();
    }
    await flush();
    expect(source.streams).toHaveLength(1);
    const stats = manager.stats();
    expect(stats.cachedTransactions).toBeLessThanOrEqual(10);
    expect(stats.recentIds).toBeLessThanOrEqual(20);
    expect(stats.queued).toBe(0);
  });

  it('resyncs from the cursor instead of queueing without limit', async () => {
    makeManager({ maxQueue: 5 });
    const received = vi.fn();
    manager.subscribe(SELLER, { onPayment: received });
    let release!: (memo: TransactionMemo) => void;
    source.loadTransaction.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    const first = source.live();
    for (let n = 1; n <= 20; n += 1) first.handlers.onmessage(record(n, { transaction: undefined }));
    expect(manager.stats().queued).toBeLessThanOrEqual(5);
    expect(first.closed).toBe(true);

    source.loadTransaction.mockResolvedValue({ memo: 'X', memo_type: 'text' });
    release({ memo: 'X', memo_type: 'text' });
    await vi.advanceTimersByTimeAsync(1000);
    // Reconnected from the last delivered position (nothing was delivered yet).
    expect(source.live().cursor).toBe('now');
    expect(received).not.toHaveBeenCalled();
  });

  it('dispose closes every stream', () => {
    manager.subscribe(SELLER, { onPayment: vi.fn() });
    manager.subscribe(OTHER, { onPayment: vi.fn() });
    manager.dispose();
    expect(source.streams.every((s) => s.closed)).toBe(true);
    expect(manager.activeAccounts).toBe(0);
  });
});

describe('shared manager', () => {
  it('survives module re-evaluation (hot reload) instead of leaving an orphan', () => {
    replaceSharedAccountStreamManager(undefined);
    const create = vi.fn(() => new FakeSource());
    const first = getSharedAccountStreamManager(create);
    const second = getSharedAccountStreamManager(create);
    expect(second).toBe(first);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('PaymentMonitor', () => {
  it('tracks monitored addresses', () => {
    expect(paymentMonitor.isMonitoring(SELLER)).toBe(false);
    paymentMonitor.startMonitoring(SELLER);
    paymentMonitor.startMonitoring(SELLER);
    paymentMonitor.startMonitoring(OTHER);
    expect(paymentMonitor.isMonitoring(SELLER)).toBe(true);
    expect(paymentMonitor.getActiveCount()).toBe(2);
    paymentMonitor.stopMonitoring(SELLER);
    expect(paymentMonitor.isMonitoring(SELLER)).toBe(false);
    paymentMonitor.stopAll();
    expect(paymentMonitor.getActiveCount()).toBe(0);
    expect(source.streams.every((s) => s.closed)).toBe(true);
  });

  it('keeps every callback across a reconnect', async () => {
    const first = vi.fn();
    const second = vi.fn();
    paymentMonitor.startMonitoring(SELLER, first);
    paymentMonitor.startMonitoring(SELLER, second);
    source.live().handlers.onopen();
    source.live().handlers.onerror(new Error('drop'));
    await vi.advanceTimersByTimeAsync(1000);
    source.live().handlers.onmessage(record(1));
    await flush();
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ hash: 'tx-1', memo: 'INV-1', assetCode: 'XLM' }));
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('ignores outgoing payments', async () => {
    const cb = vi.fn();
    paymentMonitor.startMonitoring(SELLER, cb);
    source.live().handlers.onmessage(record(1, { from: SELLER, to: PAYER }));
    await flush();
    expect(cb).not.toHaveBeenCalled();
  });

  it('toasts once when live, once per outage, and once on recovery', async () => {
    paymentMonitor.startMonitoring(SELLER);
    source.live().handlers.onopen();
    expect(toast.success).toHaveBeenCalledWith('Payment monitoring active', expect.anything());

    // One outage with several failed attempts → one error toast.
    for (let i = 0; i < 3; i += 1) {
      source.live().handlers.onerror(new Error('down'));
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('Payment monitoring disconnected', expect.anything());

    source.live().handlers.onopen();
    const successes = vi.mocked(toast.success).mock.calls.map(([title]) => title);
    expect(successes).toEqual(['Payment monitoring active', 'Payment monitoring reconnected']);
  });

  it('exposes connection state to the UI', () => {
    const states: string[] = [];
    paymentMonitor.onStateChange(SELLER, (s) => states.push(s));
    paymentMonitor.startMonitoring(SELLER);
    source.live().handlers.onopen();
    expect(paymentMonitor.getState(SELLER)).toBe('live');
    paymentMonitor.stopMonitoring(SELLER);
    expect(states).toEqual(['connecting', 'live', 'idle']);
  });

  it('shares the stream with other subscribers and leaves it open for them', async () => {
    paymentMonitor.startMonitoring(SELLER);
    const close = streamPayments(SELLER, vi.fn());
    expect(source.streams).toHaveLength(1);
    paymentMonitor.stopMonitoring(SELLER);
    expect(source.openCount()).toBe(1);
    close();
    expect(source.openCount()).toBe(0);
  });
});

describe('streamInvoicePayments()', () => {
  it('reports only matching incoming payments, each transaction once, and closes', async () => {
    const onPayment = vi.fn();
    const close = streamInvoicePayments(SELLER, 'INV-1', onPayment, vi.fn());
    const s = source.live();
    s.handlers.onmessage(record(1));
    s.handlers.onmessage(record(2, { transaction: { memo: 'OTHER', memo_type: 'text' } }));
    s.handlers.onmessage(record(3, { transaction_hash: 'tx-1' })); // second op, same tx
    s.handlers.onmessage(record(4, { from: SELLER, to: PAYER }));
    await flush();
    expect(onPayment.mock.calls).toEqual([['tx-1']]);
    close();
    expect(s.closed).toBe(true);
  });

  it('reports each outage once and keeps delivering after reconnecting', async () => {
    const onPayment = vi.fn();
    const onError = vi.fn();
    streamInvoicePayments(SELLER, 'INV-1', onPayment, onError);
    source.live().handlers.onopen();
    source.live().handlers.onerror(new Error('drop'));
    await vi.advanceTimersByTimeAsync(1000);
    source.live().handlers.onerror(new Error('still down'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(onError).toHaveBeenCalledTimes(1);

    source.live().handlers.onopen();
    source.live().handlers.onmessage(record(5));
    await flush();
    expect(onPayment).toHaveBeenCalledWith('tx-5');
  });

  it('reports a first connection that never succeeds, so the caller can fall back', () => {
    const onError = vi.fn();
    streamInvoicePayments(SELLER, 'INV-1', vi.fn(), onError);
    source.live().handlers.onerror(new Error('refused'));
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('streamPayments()', () => {
  it('delivers raw payment records in either direction on the shared stream', async () => {
    const onPayment = vi.fn();
    const close = streamPayments(SELLER, onPayment);
    source.live().handlers.onmessage(record(1));
    source.live().handlers.onmessage(record(2, { from: SELLER, to: PAYER }));
    source.live().handlers.onmessage(record(3, { type: 'create_account', account: SELLER }));
    await flush();
    expect(onPayment.mock.calls.map(([r]) => r.id)).toEqual(['op-1', 'op-2']);
    close();
  });
});

describe('createHorizonPaymentSource', () => {
  class FakeEventSource {
    static last: FakeEventSource;
    onopen: (() => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    listeners: Record<string, () => void> = {};
    closed = false;
    constructor(public url: string) {
      FakeEventSource.last = this;
    }
    addEventListener(type: string, fn: () => void) {
      this.listeners[type] = fn;
    }
    close() {
      this.closed = true;
    }
  }

  function server(callResult: () => Promise<unknown>) {
    return {
      serverURL: { toString: () => 'https://horizon.example/' },
      transactions: () => ({ transaction: () => ({ call: async () => ({ memo: 'M', memo_type: 'text' }) }) }),
      payments: () => ({ forAccount: () => ({ cursor: () => ({ limit: () => ({ call: callResult }) }) }) }),
    };
  }

  it('streams from the cursor with the transaction joined, and parses records', () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const handlers = { onopen: vi.fn(), onmessage: vi.fn(), onerror: vi.fn() };
    const close = createHorizonPaymentSource(server(async () => ({}))).open(SELLER, '123', handlers);
    const url = new URL(FakeEventSource.last.url);
    expect(url.pathname).toBe(`/accounts/${SELLER}/payments`);
    expect(url.searchParams.get('cursor')).toBe('123');
    expect(url.searchParams.get('join')).toBe('transactions');

    FakeEventSource.last.onopen!();
    FakeEventSource.last.onmessage!({ data: '"hello"' });
    FakeEventSource.last.onmessage!({ data: JSON.stringify(record(1)) });
    FakeEventSource.last.listeners.close();
    expect(handlers.onopen).toHaveBeenCalled();
    expect(handlers.onmessage).toHaveBeenCalledTimes(1);
    expect(handlers.onerror).toHaveBeenCalledTimes(1);
    close();
    expect(FakeEventSource.last.closed).toBe(true);
    vi.unstubAllGlobals();
  });

  it('classifies a 4xx on the stored cursor as rejected and other failures as unknown', async () => {
    const rejected = createHorizonPaymentSource(
      server(async () => Promise.reject({ response: { status: 400 } })),
    );
    const unknown = createHorizonPaymentSource(
      server(async () => Promise.reject({ response: { status: 503 } })),
    );
    const ok = createHorizonPaymentSource(server(async () => ({ records: [] })));
    await expect(rejected.checkCursor!(SELLER, '1')).resolves.toBe('rejected');
    await expect(unknown.checkCursor!(SELLER, '1')).resolves.toBe('unknown');
    await expect(ok.checkCursor!(SELLER, '1')).resolves.toBe('ok');
  });
});
