/**
 * AccountStreamManager: one resumable Horizon payments stream per account,
 * shared by every part of the browser app (issue #1260).
 *
 * - At most one stream per account, reference-counted across subscribers and
 *   closed when the last one leaves.
 * - Remembers the paging token of the last delivered record and resumes from
 *   it after any disconnect, so a payment that lands while reconnecting is
 *   still delivered, and none is delivered twice.
 * - Reconnects with capped exponential backoff and jitter; pauses while the
 *   tab is hidden or the browser is offline and resumes from the stored token.
 * - Asks Horizon to embed each record's transaction (`join=transactions`), so
 *   the memo needs no extra request; if the embed is missing, one lookup per
 *   transaction hash, cached.
 * - Subscribers register filters (direction, memo, asset, operation type) and
 *   receive typed events. A throwing subscriber affects nobody else.
 * - Connection state (idle, connecting, live, retrying, paused) is observable.
 * - Every internal collection is bounded.
 */

export type StreamState = 'idle' | 'connecting' | 'live' | 'retrying' | 'paused';

export type PaymentDirection = 'incoming' | 'outgoing';

/** A Horizon payments-endpoint record, as JSON. */
export interface HorizonPaymentRecord {
  id: string;
  paging_token: string;
  type: string;
  transaction_hash: string;
  created_at: string;
  from?: string;
  to?: string;
  amount?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  source_account?: string;
  account?: string;
  funder?: string;
  starting_balance?: string;
  /** Embedded by `join=transactions` (raw JSON). */
  transaction?: unknown;
  /** Embedded transaction as the SDK's record parser names it. */
  transaction_attr?: unknown;
  [key: string]: unknown;
}

export interface TransactionMemo {
  memo?: string;
  memo_type?: string;
}

export interface PaymentEvent {
  account: string;
  id: string;
  pagingToken: string;
  type: string;
  hash: string;
  direction: PaymentDirection;
  from: string;
  to: string;
  amount: string;
  assetCode: string;
  assetIssuer?: string;
  memo?: string;
  memoType?: string;
  timestamp: Date;
  record: HorizonPaymentRecord;
}

export interface PaymentFilter {
  /** Default: either direction. */
  direction?: PaymentDirection | 'any';
  /** Exact memo text. */
  memo?: string;
  /** `XLM` for native. */
  assetCode?: string;
  assetIssuer?: string;
  /** Operation types to deliver. Default: `['payment']`. */
  types?: string[];
}

export type GapReason = 'cursor-rejected';

export interface Subscriber {
  filter?: PaymentFilter;
  onPayment: (event: PaymentEvent) => void;
  onStateChange?: (state: StreamState) => void;
  /**
   * Records may have been missed (e.g. the stored paging token was too old
   * for Horizon); the stream restarted from now. Reconcile by other means.
   */
  onGap?: (reason: GapReason) => void;
}

export interface StreamHandlers {
  onopen(): void;
  onmessage(record: HorizonPaymentRecord): void;
  onerror(error: unknown): void;
}

/** Where streams and transactions come from (Horizon in the app, fakes in tests). */
export interface PaymentStreamSource {
  /** Open a payments stream for `account` after `cursor`; returns close. */
  open(account: string, cursor: string, handlers: StreamHandlers): () => void;
  loadTransaction(hash: string): Promise<TransactionMemo>;
  /** Whether Horizon still accepts `cursor` for this account. */
  checkCursor?(account: string, cursor: string): Promise<'ok' | 'rejected' | 'unknown'>;
}

export interface AccountStreamManagerOptions {
  source: PaymentStreamSource;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Close a hidden tab's streams after this long; resume when visible. */
  hiddenGraceMs?: number;
  /** Failed reconnects from a stored token before checking the token. */
  failuresBeforeCursorCheck?: number;
  /** Max records waiting for delivery per account before resyncing. */
  maxQueue?: number;
  /** Transactions kept in the memo cache. */
  maxCachedTransactions?: number;
  /** Ids remembered for de-duplicating non-numeric paging tokens. */
  maxRecentIds?: number;
  random?: () => number;
}

const NOW = 'now';

function isNumericToken(token: string): boolean {
  return /^\d+$/.test(token);
}

/** -1, 0 or 1; numeric paging tokens compared exactly, beyond 2^53. */
function compareTokens(a: string, b: string): number {
  if (isNumericToken(a) && isNumericToken(b)) {
    if (a.length !== b.length) return a.length < b.length ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return 0;
}

/** A Set that forgets its oldest entries beyond `max`. */
class BoundedSet<T> {
  private items = new Set<T>();
  constructor(private readonly max: number) {}
  has(item: T): boolean {
    return this.items.has(item);
  }
  add(item: T): void {
    this.items.delete(item);
    this.items.add(item);
    while (this.items.size > this.max) {
      this.items.delete(this.items.values().next().value as T);
    }
  }
  get size(): number {
    return this.items.size;
  }
}

function embeddedTransaction(record: HorizonPaymentRecord): TransactionMemo | null {
  const candidate = record.transaction_attr ?? record.transaction;
  if (candidate && typeof candidate === 'object' && 'memo_type' in (candidate as object)) {
    return candidate as TransactionMemo;
  }
  return null;
}

function counterparties(record: HorizonPaymentRecord): { from: string; to: string; amount: string } {
  if (record.type === 'create_account') {
    return {
      from: String(record.funder ?? record.source_account ?? ''),
      to: String(record.account ?? ''),
      amount: String(record.starting_balance ?? '0'),
    };
  }
  return {
    from: String(record.from ?? record.source_account ?? ''),
    to: String(record.to ?? ''),
    amount: String(record.amount ?? '0'),
  };
}

export function matchesFilter(event: PaymentEvent, filter: PaymentFilter = {}): boolean {
  const types = filter.types ?? ['payment'];
  if (!types.includes(event.type)) return false;
  if (filter.direction && filter.direction !== 'any' && filter.direction !== event.direction) {
    return false;
  }
  if (filter.memo !== undefined && event.memo !== filter.memo) return false;
  if (filter.assetCode !== undefined && event.assetCode !== filter.assetCode) return false;
  if (filter.assetIssuer !== undefined && event.assetIssuer !== filter.assetIssuer) return false;
  return true;
}

interface SubscriberEntry extends Subscriber {
  active: boolean;
}

class AccountStream {
  readonly subscribers = new Set<SubscriberEntry>();
  state: StreamState = 'idle';
  cursor = NOW;
  close: (() => void) | null = null;
  generation = 0;
  attempt = 0;
  failuresSinceDelivery = 0;
  retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Records awaiting delivery, tagged with the connection they came from. */
  queue: Array<{ record: HorizonPaymentRecord; generation: number }> = [];
  draining = false;
  recentIds: BoundedSet<string>;

  constructor(readonly account: string, maxRecentIds: number) {
    this.recentIds = new BoundedSet(maxRecentIds);
  }
}

export class AccountStreamManager {
  private streams = new Map<string, AccountStream>();
  private transactions = new Map<string, Promise<TransactionMemo>>();
  private readonly source: PaymentStreamSource;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly hiddenGraceMs: number;
  private readonly failuresBeforeCursorCheck: number;
  private readonly maxQueue: number;
  private readonly maxCachedTransactions: number;
  private readonly maxRecentIds: number;
  private readonly random: () => number;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private suspended = false;
  private listening = false;

  constructor(options: AccountStreamManagerOptions) {
    this.source = options.source;
    this.baseDelayMs = options.baseDelayMs ?? 1_000;
    this.maxDelayMs = options.maxDelayMs ?? 30_000;
    this.hiddenGraceMs = options.hiddenGraceMs ?? 30_000;
    this.failuresBeforeCursorCheck = options.failuresBeforeCursorCheck ?? 3;
    this.maxQueue = options.maxQueue ?? 200;
    this.maxCachedTransactions = options.maxCachedTransactions ?? 200;
    this.maxRecentIds = options.maxRecentIds ?? 200;
    this.random = options.random ?? Math.random;
  }

  /** Subscribe to an account's payments. Returns unsubscribe (idempotent). */
  subscribe(account: string, subscriber: Subscriber): () => void {
    let stream = this.streams.get(account);
    if (!stream) {
      stream = new AccountStream(account, this.maxRecentIds);
      this.streams.set(account, stream);
    }
    const entry: SubscriberEntry = { ...subscriber, active: true };
    stream.subscribers.add(entry);
    this.listen();
    if (stream.subscribers.size === 1) this.connect(stream);
    else this.notifySubscriber(entry, stream.state);

    return () => {
      if (!entry.active) return;
      entry.active = false;
      stream!.subscribers.delete(entry);
      if (stream!.subscribers.size === 0) this.teardown(stream!);
    };
  }

  getState(account: string): StreamState {
    return this.streams.get(account)?.state ?? 'idle';
  }

  /** Stored resume position for an account (`now` before the first record). */
  getCursor(account: string): string | undefined {
    return this.streams.get(account)?.cursor;
  }

  subscriberCount(account: string): number {
    return this.streams.get(account)?.subscribers.size ?? 0;
  }

  get activeAccounts(): number {
    return this.streams.size;
  }

  /** Sizes of internal collections (tests and diagnostics). */
  stats(): { accounts: number; cachedTransactions: number; queued: number; recentIds: number } {
    let queued = 0;
    let recentIds = 0;
    for (const stream of this.streams.values()) {
      queued += stream.queue.length;
      recentIds += stream.recentIds.size;
    }
    return {
      accounts: this.streams.size,
      cachedTransactions: this.transactions.size,
      queued,
      recentIds,
    };
  }

  /** Close everything and drop every subscriber (page unload, hot reload). */
  dispose(): void {
    for (const stream of [...this.streams.values()]) {
      for (const entry of stream.subscribers) entry.active = false;
      stream.subscribers.clear();
      this.teardown(stream);
    }
    this.unlisten();
  }

  // ---- connection lifecycle ------------------------------------------------

  private connect(stream: AccountStream): void {
    if (stream.subscribers.size === 0) return;
    if (this.shouldPause()) {
      this.setState(stream, 'paused');
      return;
    }
    this.closeStream(stream);
    const generation = ++stream.generation;
    const current = () => stream.generation === generation && this.streams.get(stream.account) === stream;
    this.setState(stream, 'connecting');

    try {
      stream.close = this.source.open(stream.account, stream.cursor, {
        onopen: () => {
          if (!current()) return;
          stream.attempt = 0;
          this.setState(stream, 'live');
        },
        onmessage: (record) => {
          if (!current()) return;
          if (stream.state !== 'live') {
            stream.attempt = 0;
            this.setState(stream, 'live');
          }
          this.enqueue(stream, record);
        },
        onerror: (error) => {
          if (!current()) return;
          console.warn(`Payment stream for ${stream.account} failed:`, error);
          this.retry(stream);
        },
      });
    } catch (error) {
      console.warn(`Payment stream for ${stream.account} could not open:`, error);
      this.retry(stream);
    }
  }

  private retry(stream: AccountStream): void {
    this.closeStream(stream);
    stream.generation += 1;
    if (stream.subscribers.size === 0) return;
    if (this.shouldPause()) {
      this.setState(stream, 'paused');
      return;
    }
    stream.failuresSinceDelivery += 1;
    this.setState(stream, 'retrying');
    if (stream.retryTimer) return;

    const delay = this.backoff(stream.attempt++);
    stream.retryTimer = setTimeout(() => {
      stream.retryTimer = null;
      void this.beforeReconnect(stream).then(() => {
        if (this.streams.get(stream.account) === stream && stream.state === 'retrying') {
          this.connect(stream);
        }
      });
    }, delay);
  }

  /** Capped exponential backoff with "equal jitter": half fixed, half random. */
  private backoff(attempt: number): number {
    const ceiling = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** Math.min(attempt, 30));
    return Math.round(ceiling / 2 + this.random() * (ceiling / 2));
  }

  /**
   * After repeated failures from a stored token, ask Horizon whether it still
   * accepts the token. If not (too old for its history), restart from now and
   * tell subscribers that records may have been missed.
   */
  private async beforeReconnect(stream: AccountStream): Promise<void> {
    if (
      stream.cursor === NOW ||
      !this.source.checkCursor ||
      stream.failuresSinceDelivery < this.failuresBeforeCursorCheck
    ) {
      return;
    }
    let verdict: 'ok' | 'rejected' | 'unknown' = 'unknown';
    try {
      verdict = await this.source.checkCursor(stream.account, stream.cursor);
    } catch {
      verdict = 'unknown';
    }
    if (verdict !== 'rejected') return;
    stream.cursor = NOW;
    stream.failuresSinceDelivery = 0;
    stream.queue = [];
    for (const entry of [...stream.subscribers]) {
      if (!entry.active || !entry.onGap) continue;
      try {
        entry.onGap('cursor-rejected');
      } catch (error) {
        console.error('Payment stream gap handler failed:', error);
      }
    }
  }

  private closeStream(stream: AccountStream): void {
    const close = stream.close;
    stream.close = null;
    if (close) {
      try {
        close();
      } catch (error) {
        console.warn('Closing payment stream failed:', error);
      }
    }
  }

  private teardown(stream: AccountStream): void {
    stream.generation += 1;
    if (stream.retryTimer) clearTimeout(stream.retryTimer);
    stream.retryTimer = null;
    this.closeStream(stream);
    stream.queue = [];
    stream.state = 'idle';
    this.streams.delete(stream.account);
    if (this.streams.size === 0) this.unlisten();
  }

  // ---- delivery ------------------------------------------------------------

  private enqueue(stream: AccountStream, record: HorizonPaymentRecord): void {
    if (!record || typeof record !== 'object' || typeof record.paging_token !== 'string') return;
    if (stream.queue.length >= this.maxQueue) {
      // Delivery is falling behind. Nothing is lost: the cursor only moves on
      // delivery, so reconnecting resumes from the last delivered record.
      stream.queue = [];
      this.retry(stream);
      return;
    }
    stream.queue.push({ record, generation: stream.generation });
    if (!stream.draining) void this.drain(stream);
  }

  /** Deliver records strictly in order; the cursor follows each delivery. */
  private async drain(stream: AccountStream): Promise<void> {
    stream.draining = true;
    try {
      while (stream.queue.length > 0) {
        const { record, generation } = stream.queue.shift()!;
        if (generation !== stream.generation || this.isDuplicate(stream, record)) continue;
        const event = await this.toEvent(stream.account, record);
        if (this.streams.get(stream.account) !== stream) return;
        // The connection changed while the memo was loading. Drop the record:
        // the new connection started from the cursor, so it resends it.
        if (generation !== stream.generation) continue;
        stream.cursor = record.paging_token;
        stream.recentIds.add(String(record.id));
        stream.failuresSinceDelivery = 0;
        this.deliver(stream, event);
      }
    } finally {
      stream.draining = false;
    }
  }

  /** At or before the stored position, or an id already delivered. */
  private isDuplicate(stream: AccountStream, record: HorizonPaymentRecord): boolean {
    if (
      isNumericToken(record.paging_token) &&
      isNumericToken(stream.cursor) &&
      compareTokens(record.paging_token, stream.cursor) <= 0
    ) {
      return true;
    }
    return stream.recentIds.has(String(record.id));
  }

  private deliver(stream: AccountStream, event: PaymentEvent): void {
    for (const entry of [...stream.subscribers]) {
      // A subscriber removed by an earlier callback in this loop gets nothing.
      if (!entry.active || !matchesFilter(event, entry.filter)) continue;
      try {
        entry.onPayment(event);
      } catch (error) {
        console.error('Payment subscriber failed:', error);
      }
    }
  }

  private async toEvent(account: string, record: HorizonPaymentRecord): Promise<PaymentEvent> {
    const { from, to, amount } = counterparties(record);
    let transaction = embeddedTransaction(record);
    if (!transaction && typeof record.transaction_hash === 'string') {
      transaction = await this.lookupTransaction(record.transaction_hash);
    }
    const native = record.asset_type === 'native' || record.type === 'create_account';
    return {
      account,
      id: String(record.id),
      pagingToken: record.paging_token,
      type: record.type,
      hash: record.transaction_hash,
      direction: to === account ? 'incoming' : 'outgoing',
      from,
      to,
      amount,
      assetCode: native ? 'XLM' : String(record.asset_code ?? ''),
      assetIssuer: native ? undefined : record.asset_issuer,
      memo: transaction?.memo ?? undefined,
      memoType: transaction?.memo_type ?? undefined,
      timestamp: new Date(record.created_at),
      record,
    };
  }

  /** One request per hash, cached (bounded); failures are not cached. */
  private lookupTransaction(hash: string): Promise<TransactionMemo | null> {
    let pending = this.transactions.get(hash);
    if (!pending) {
      pending = this.source.loadTransaction(hash);
      this.transactions.set(hash, pending);
      while (this.transactions.size > this.maxCachedTransactions) {
        this.transactions.delete(this.transactions.keys().next().value as string);
      }
      pending.catch(() => {
        if (this.transactions.get(hash) === pending) this.transactions.delete(hash);
      });
    }
    return pending.catch((error) => {
      console.warn(`Could not load transaction ${hash} for its memo:`, error);
      return null;
    });
  }

  // ---- state, visibility, connectivity -------------------------------------

  private setState(stream: AccountStream, state: StreamState): void {
    if (stream.state === state) return;
    stream.state = state;
    for (const entry of [...stream.subscribers]) this.notifySubscriber(entry, state);
  }

  private notifySubscriber(entry: SubscriberEntry, state: StreamState): void {
    if (!entry.active || !entry.onStateChange) return;
    try {
      entry.onStateChange(state);
    } catch (error) {
      console.error('Payment stream state listener failed:', error);
    }
  }

  private shouldPause(): boolean {
    if (this.suspended) return true;
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  private isHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }

  private pauseAll(): void {
    for (const stream of this.streams.values()) {
      if (stream.retryTimer) clearTimeout(stream.retryTimer);
      stream.retryTimer = null;
      stream.generation += 1;
      this.closeStream(stream);
      stream.queue = [];
      this.setState(stream, 'paused');
    }
  }

  private resumeAll(): void {
    if (this.shouldPause()) return;
    for (const stream of this.streams.values()) {
      if (stream.state === 'paused') {
        stream.attempt = 0;
        this.connect(stream);
      }
    }
  }

  private readonly onVisibility = () => {
    if (this.isHidden()) {
      if (this.hiddenTimer) return;
      this.hiddenTimer = setTimeout(() => {
        this.hiddenTimer = null;
        this.suspended = true;
        this.pauseAll();
      }, this.hiddenGraceMs);
      return;
    }
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    this.hiddenTimer = null;
    if (this.suspended) {
      this.suspended = false;
      this.resumeAll();
    }
  };

  private readonly onOffline = () => this.pauseAll();
  private readonly onOnline = () => this.resumeAll();

  private listen(): void {
    if (this.listening || typeof window === 'undefined') return;
    this.listening = true;
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('offline', this.onOffline);
    window.addEventListener('online', this.onOnline);
  }

  private unlisten(): void {
    if (!this.listening) return;
    this.listening = false;
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('offline', this.onOffline);
    window.removeEventListener('online', this.onOnline);
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    this.hiddenTimer = null;
    this.suspended = false;
  }
}

// ---- Horizon source --------------------------------------------------------

/** The part of a Horizon `Server` the source needs. */
export interface HorizonServerLike {
  serverURL: { toString(): string };
  transactions(): { transaction(hash: string): { call(): Promise<TransactionMemo> } };
  payments(): {
    forAccount(account: string): {
      cursor(cursor: string): { limit(n: number): { call(): Promise<unknown> } };
    };
  };
}

/**
 * Payments streams straight from Horizon over EventSource (not the SDK's
 * `stream()`, which hides the open event and reconnects on its own), with the
 * parent transaction embedded.
 */
export function createHorizonPaymentSource(server: HorizonServerLike): PaymentStreamSource {
  return {
    open(account, cursor, handlers) {
      if (typeof EventSource === 'undefined') {
        throw new Error('EventSource is not available');
      }
      const base = server.serverURL.toString().replace(/\/?$/, '/');
      const url = new URL(`accounts/${encodeURIComponent(account)}/payments`, base);
      url.searchParams.set('cursor', cursor);
      url.searchParams.set('join', 'transactions');
      const es = new EventSource(url.toString());
      es.onopen = () => handlers.onopen();
      es.onerror = (event) => handlers.onerror(event);
      es.onmessage = (event) => {
        let record: unknown;
        try {
          record = JSON.parse(event.data);
        } catch {
          return;
        }
        // Horizon's greeting and keep-alives are not records.
        if (record && typeof record === 'object' && 'paging_token' in record) {
          handlers.onmessage(record as HorizonPaymentRecord);
        }
      };
      // Horizon ends a stream with a "close" event; treat it as a disconnect.
      es.addEventListener('close', () => handlers.onerror(new Error('Horizon closed the stream')));
      return () => es.close();
    },
    loadTransaction(hash) {
      return server.transactions().transaction(hash).call();
    },
    async checkCursor(account, cursor) {
      try {
        await server.payments().forAccount(account).cursor(cursor).limit(1).call();
        return 'ok';
      } catch (error: any) {
        const status = error?.response?.status;
        return typeof status === 'number' && status >= 400 && status < 500 ? 'rejected' : 'unknown';
      }
    },
  };
}

// ---- shared instance -------------------------------------------------------

const GLOBAL_KEY = '__quittanceAccountStreamManager';

/**
 * The app-wide manager. Kept on globalThis so a hot-reloaded module reuses
 * the running instance (and its streams) instead of leaving an orphaned copy
 * that nobody can close.
 */
export function getSharedAccountStreamManager(
  createSource: () => PaymentStreamSource,
): AccountStreamManager {
  const holder = globalThis as typeof globalThis & { [GLOBAL_KEY]?: AccountStreamManager };
  if (!holder[GLOBAL_KEY]) {
    holder[GLOBAL_KEY] = new AccountStreamManager({ source: createSource() });
    if (typeof window !== 'undefined') {
      // A page kept in the back/forward cache (persisted) comes back alive, so keep its streams.
      window.addEventListener('pagehide', (event) => {
        if (!event.persisted) holder[GLOBAL_KEY]?.dispose();
      });
    }
  }
  return holder[GLOBAL_KEY]!;
}

/**
 * Swap the shared instance, disposing the previous one (tests, and tooling
 * that needs a clean slate). Pass undefined to clear it.
 */
export function replaceSharedAccountStreamManager(manager: AccountStreamManager | undefined): void {
  const holder = globalThis as typeof globalThis & { [GLOBAL_KEY]?: AccountStreamManager };
  if (holder[GLOBAL_KEY] && holder[GLOBAL_KEY] !== manager) holder[GLOBAL_KEY]!.dispose();
  holder[GLOBAL_KEY] = manager;
}
