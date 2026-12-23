/**
 * Restart-safe, cursor-based Stellar payment ingester.
 *
 * Replaces stateless 50-record descending polling with forward cursor ingestion:
 * - Persists each watched account's Horizon paging token in `ingest_cursors`.
 * - Reads parent transactions embedded in payment records (`join=transactions`),
 *   so zero per-record transaction requests are issued.
 * - Derives initial cursors for newly watched accounts from their oldest pending
 *   invoice's `createdAt` timestamp (never `cursor('now')`).
 * - Maintains bounded simultaneous Horizon event streams with automatic resume,
 *   falling back to cursor-based polling with exponential backoff when streaming
 *   is unavailable or drops, and fairly polling overflow accounts round-robin.
 * - Watches only accounts with active pending invoices, releasing streams and
 *   watches when invoices settle, cancel, or expire.
 * - Advances persisted cursors only after records have been processed, with
 *   idempotent settlement on replay.
 * - Guarantees poll passes never overlap.
 */

import { assertInvoiceSettleable, runExpirySweep } from '../utils/invoice-expiry';
import { verifyInvoicePayment } from '../utils/verify-invoice-payment';
import { amountsMatch } from '../utils/amount-compare';
import {
  isBeforeHistoryError,
  type PaymentPage,
  type PaymentPageOptions,
  type PaymentRecord,
  type StreamAccountPaymentsOptions,
} from './stellar.service';
import {
  memoryIngestCursorStore,
  type IngestCursorStore,
} from '../storage/ingest-cursor-store';

export interface PaymentIngesterStore {
  markExpiredInvoices(): Promise<number> | number;
  getPendingInvoices(): Promise<any[]> | any[];
  getInvoiceByTxHash(txHash: string): Promise<any | null> | any | null;
  markAsPaid(
    invoiceId: string,
    txHash: string,
    payerPublicKey: string,
    ledgerSeq?: number,
    paidAt?: Date,
  ): Promise<any>;
}

export interface PaymentIngesterFeed {
  getPaymentsPage?(
    publicKey: string,
    options?: PaymentPageOptions,
  ): Promise<PaymentPage>;
  findInitialCursor?(publicKey: string, since: Date): Promise<string>;
  streamAccountPayments?(
    publicKey: string,
    options: StreamAccountPaymentsOptions,
  ): () => void;
  /** Legacy fallback for unit tests that supply only `getRecentPayments`. */
  getRecentPayments?(publicKey: string, limit?: number): Promise<PaymentRecord[]>;
}

export interface PaymentIngesterOptions {
  cursorStore?: IngestCursorStore;
  /** Poll interval in milliseconds (default: 5000). */
  pollIntervalMs?: number;
  /** Maximum number of simultaneous live Horizon event streams (default: 10). */
  maxConcurrentStreams?: number;
  /** Records requested per Horizon page (default: 200, max 200). */
  pageLimit?: number;
  /** Safety cap on forward pages drained per account in one pass (default: 50). */
  maxPagesPerPass?: number;
  /** Initial polling backoff after a Horizon or stream error in ms (default: 1000). */
  initialBackoffMs?: number;
  /** Maximum polling backoff in ms (default: 60000). */
  maxBackoffMs?: number;
  /** Wait before attempting to re-open a live stream after a stream error in ms (default: 30000). */
  streamReconnectMs?: number;
  /** Enable Horizon event streaming when the feed supports it (default: true). */
  enableStreaming?: boolean;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

interface AccountWatchState {
  account: string;
  oldestInvoiceCreatedAt: Date;
  invoices: any[];
  closeStream?: () => void;
  streamQueue: Promise<void>;
  streamDisabledUntil: number;
  consecutiveFailures: number;
  nextPollEligibleAt: number;
}

export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_MAX_CONCURRENT_STREAMS = 10;
export const DEFAULT_PAGE_LIMIT = 200;
export const DEFAULT_MAX_PAGES_PER_PASS = 50;
export const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
export const DEFAULT_MAX_BACKOFF_MS = 60_000;
export const DEFAULT_STREAM_RECONNECT_MS = 30_000;

function readEnvInt(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

export class PaymentIngester {
  private readonly store: PaymentIngesterStore;
  private readonly feed: PaymentIngesterFeed;
  private readonly cursorStore: IngestCursorStore;
  private readonly pollIntervalMs: number;
  private readonly maxConcurrentStreams: number;
  private readonly pageLimit: number;
  private readonly maxPagesPerPass: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly streamReconnectMs: number;
  private readonly enableStreaming: boolean;
  private readonly clock: () => number;

  private readonly accounts = new Map<string, AccountWatchState>();
  private pollOrder: string[] = [];
  private roundRobinOffset = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private passInFlight: Promise<void> | null = null;
  private refreshQueued = false;

  constructor(
    store: PaymentIngesterStore,
    feed: PaymentIngesterFeed,
    options: PaymentIngesterOptions = {},
  ) {
    this.store = store;
    this.feed = feed;
    this.cursorStore = options.cursorStore ?? memoryIngestCursorStore;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxConcurrentStreams = Math.max(
      0,
      options.maxConcurrentStreams ??
        readEnvInt('INGEST_MAX_STREAMS', DEFAULT_MAX_CONCURRENT_STREAMS, 0),
    );
    this.pageLimit = Math.min(Math.max(options.pageLimit ?? DEFAULT_PAGE_LIMIT, 1), 200);
    this.maxPagesPerPass = Math.max(options.maxPagesPerPass ?? DEFAULT_MAX_PAGES_PER_PASS, 1);
    this.initialBackoffMs = Math.max(options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS, 1);
    this.maxBackoffMs = Math.max(options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS, this.initialBackoffMs);
    this.streamReconnectMs = Math.max(options.streamReconnectMs ?? DEFAULT_STREAM_RECONNECT_MS, 0);
    this.enableStreaming = options.enableStreaming ?? true;
    this.clock = options.now ?? (() => Date.now());
  }

  /** Start the ingester loop and attach streams for watched accounts. */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.runPass();
    this.timer = setInterval(() => {
      if (this.passInFlight) {
        return;
      }
      void this.runPass();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  /** Stop polling and close all open Horizon streams. */
  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const state of this.accounts.values()) {
      this.closeAccountStream(state);
    }
    this.accounts.clear();
    this.pollOrder = [];
  }

  /** Accounts currently watched because they have at least one settleable pending invoice. */
  getWatchedAccounts(): string[] {
    return Array.from(this.accounts.keys());
  }

  /** Accounts that currently have an open Horizon event stream. */
  getActiveStreamAccounts(): string[] {
    return Array.from(this.accounts.values())
      .filter((state) => Boolean(state.closeStream))
      .map((state) => state.account);
  }

  /**
   * Reconcile the watched account set immediately (for example when a new
   * invoice is created or an invoice is cancelled/settled).
   */
  async refreshWatchedAccounts(): Promise<void> {
    if (this.passInFlight) {
      this.refreshQueued = true;
      await this.passInFlight;
      return;
    }
    await this.reconcileWatchedAccounts(this.clock());
    if (this.running) {
      await this.reconcileStreams(this.clock());
    }
  }

  /**
   * Run one non-overlapping ingestion pass:
   * 1. Expire overdue invoices and refresh the watched account set (releasing
   *    any accounts whose pending invoices have settled or expired).
   * 2. Reconcile bounded simultaneous Horizon streams.
   * 3. Poll non-streamed accounts fairly using persisted forward cursors.
   */
  async runPass(nowOverride?: number): Promise<void> {
    if (this.passInFlight) {
      return this.passInFlight;
    }

    const execute = async () => {
      const now = nowOverride ?? this.clock();
      await runExpirySweep(this.store);
      await this.reconcileWatchedAccounts(now);

      if (this.running) {
        await this.reconcileStreams(now);
      }

      const pollTargets = this.selectAccountsToPoll(now);
      for (const account of pollTargets) {
        const state = this.accounts.get(account);
        if (!state) continue;
        // Skip accounts that currently have a healthy live stream attached.
        if (state.closeStream) continue;
        if (now < state.nextPollEligibleAt) continue;
        await this.pollAccount(state, now);
      }

      // Release any accounts whose last pending invoice settled during this pass.
      await this.reconcileWatchedAccounts(now);
      if (this.running) {
        await this.reconcileStreams(now);
      }
    };

    this.passInFlight = execute().finally(() => {
      this.passInFlight = null;
      if (this.refreshQueued && this.running) {
        this.refreshQueued = false;
        void this.refreshWatchedAccounts();
      }
    });

    return this.passInFlight;
  }

  private async reconcileWatchedAccounts(now: number): Promise<void> {
    const pending = await this.store.getPendingInvoices();
    const grouped = new Map<string, { invoices: any[]; oldestCreatedAt: Date }>();

    for (const invoice of pending) {
      if (!assertInvoiceSettleable(invoice, now).ok) continue;
      const account = String(invoice.sellerPublicKey);
      const createdAt =
        invoice.createdAt instanceof Date
          ? invoice.createdAt
          : invoice.createdAt
            ? new Date(invoice.createdAt)
            : new Date(now);
      const entry = grouped.get(account);
      if (entry) {
        entry.invoices.push(invoice);
        if (createdAt.getTime() < entry.oldestCreatedAt.getTime()) {
          entry.oldestCreatedAt = createdAt;
        }
      } else {
        grouped.set(account, { invoices: [invoice], oldestCreatedAt: createdAt });
      }
    }

    // Release accounts that no longer have any settleable pending invoices.
    for (const [account, state] of this.accounts) {
      if (!grouped.has(account)) {
        this.closeAccountStream(state);
        this.accounts.delete(account);
      }
    }

    // Add or update active watched accounts.
    for (const [account, { invoices, oldestCreatedAt }] of grouped) {
      const existing = this.accounts.get(account);
      if (existing) {
        existing.invoices = invoices;
        if (oldestCreatedAt.getTime() < existing.oldestInvoiceCreatedAt.getTime()) {
          existing.oldestInvoiceCreatedAt = oldestCreatedAt;
        }
      } else {
        this.accounts.set(account, {
          account,
          oldestInvoiceCreatedAt: oldestCreatedAt,
          invoices,
          streamQueue: Promise.resolve(),
          streamDisabledUntil: 0,
          consecutiveFailures: 0,
          nextPollEligibleAt: 0,
        });
      }
    }

    // Keep pollOrder aligned with currently watched accounts (preserving relative order).
    const activeSet = new Set(this.accounts.keys());
    this.pollOrder = this.pollOrder.filter((account) => activeSet.has(account));
    for (const account of activeSet) {
      if (!this.pollOrder.includes(account)) {
        this.pollOrder.push(account);
      }
    }
    if (this.pollOrder.length > 0) {
      this.roundRobinOffset %= this.pollOrder.length;
    } else {
      this.roundRobinOffset = 0;
    }
  }

  private selectAccountsToPoll(now: number): string[] {
    const nonStreamed = this.pollOrder.filter((account) => {
      const state = this.accounts.get(account);
      return state && !state.closeStream && now >= state.nextPollEligibleAt;
    });
    if (nonStreamed.length <= 1) {
      return nonStreamed;
    }

    // Fair round-robin ordering across non-streamed accounts so busy sellers
    // cannot starve others when concurrency is bounded.
    const start = this.roundRobinOffset % nonStreamed.length;
    const rotated = [
      ...nonStreamed.slice(start),
      ...nonStreamed.slice(0, start),
    ];
    this.roundRobinOffset = (start + 1) % nonStreamed.length;
    return rotated;
  }

  private async reconcileStreams(now: number): Promise<void> {
    if (
      !this.enableStreaming ||
      this.maxConcurrentStreams <= 0 ||
      typeof this.feed.streamAccountPayments !== 'function'
    ) {
      return;
    }

    let activeStreams = this.getActiveStreamAccounts().length;

    // Close excess streams if configuration or state ever exceeds the limit.
    if (activeStreams > this.maxConcurrentStreams) {
      for (const state of this.accounts.values()) {
        if (activeStreams <= this.maxConcurrentStreams) break;
        if (state.closeStream) {
          this.closeAccountStream(state);
          activeStreams -= 1;
        }
      }
      return;
    }

    for (const account of this.pollOrder) {
      if (activeStreams >= this.maxConcurrentStreams) break;
      const state = this.accounts.get(account);
      if (!state || state.closeStream) continue;
      if (now < state.streamDisabledUntil) continue;

      const attached = await this.openAccountStream(state, now);
      if (attached) {
        activeStreams += 1;
      }
    }
  }

  private async resolveCursor(state: AccountWatchState): Promise<string> {
    const stored = await this.cursorStore.getCursor(state.account);
    if (stored !== null) {
      return stored;
    }

    const derived = await this.deriveInitialCursor(
      state.account,
      state.oldestInvoiceCreatedAt,
    );
    await this.cursorStore.setCursor(state.account, derived);
    return derived;
  }

  private async deriveInitialCursor(account: string, since: Date): Promise<string> {
    if (typeof this.feed.findInitialCursor === 'function') {
      return this.feed.findInitialCursor(account, since);
    }

    if (typeof this.feed.getPaymentsPage === 'function') {
      const sinceMs = since.getTime();
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
        const page = await this.feed.getPaymentsPage(account, {
          cursor,
          limit: this.pageLimit,
          order: 'desc',
        });
        if (page.records.length === 0) return '0';
        for (const record of page.records) {
          const recordMs = Date.parse(record.createdAt);
          if (Number.isFinite(recordMs) && recordMs <= sinceMs && record.pagingToken) {
            return record.pagingToken;
          }
        }
        if (!page.hasMore || !page.lastPagingToken) return '0';
        cursor = page.lastPagingToken;
      }
      return cursor ?? '0';
    }

    return '0';
  }

  private async openAccountStream(state: AccountWatchState, now: number): Promise<boolean> {
    if (typeof this.feed.streamAccountPayments !== 'function') return false;

    let cursor: string;
    try {
      cursor = await this.resolveCursor(state);
    } catch (error) {
      this.recordFailure(state, now, error);
      return false;
    }

    // Account may have been released while resolving its cursor.
    if (!this.running || !this.accounts.has(state.account)) {
      return false;
    }

    try {
      const close = this.feed.streamAccountPayments(state.account, {
        cursor,
        onRecord: (record) => {
          state.streamQueue = state.streamQueue
            .then(async () => {
              if (!this.running || !this.accounts.has(state.account)) return;
              const eventNow = this.clock();
              await this.refreshAccountInvoices(state, eventNow);
              if (!this.accounts.has(state.account)) return;

              await this.processRecord(state, record, eventNow);

              if (record.pagingToken) {
                await this.cursorStore.setCursor(state.account, record.pagingToken);
              }
              state.consecutiveFailures = 0;

              // Release stream immediately if the seller's last pending invoice
              // settled or expired during this event.
              await this.refreshAccountInvoices(state, this.clock());
            })
            .catch((error) => {
              console.error(`Error handling streamed payment for ${state.account}:`, error);
            });
          return state.streamQueue;
        },
        onError: (error) => {
          this.handleStreamError(state, error);
        },
      });

      state.closeStream = close;
      return true;
    } catch (error) {
      this.handleStreamError(state, error);
      return false;
    }
  }

  private handleStreamError(state: AccountWatchState, error: unknown): void {
    const now = this.clock();
    this.closeAccountStream(state);

    if (isBeforeHistoryError(error)) {
      // Reset cursor so the next poll pass re-derives a valid cursor within retained history.
      void this.cursorStore.deleteCursor(state.account).catch(() => undefined);
      state.streamDisabledUntil = now + this.streamReconnectMs;
      state.nextPollEligibleAt = now;
      return;
    }

    state.streamDisabledUntil = now + this.streamReconnectMs;
    this.recordFailure(state, now, error);
  }

  private closeAccountStream(state: AccountWatchState): void {
    if (state.closeStream) {
      try {
        state.closeStream();
      } catch {
        // Ignore close errors from already-closed streams.
      }
      state.closeStream = undefined;
    }
  }

  private async refreshAccountInvoices(state: AccountWatchState, now: number): Promise<void> {
    const pending = await this.store.getPendingInvoices();
    const active = pending.filter(
      (inv) =>
        inv.sellerPublicKey === state.account &&
        assertInvoiceSettleable(inv, now).ok,
    );
    if (active.length === 0) {
      this.closeAccountStream(state);
      this.accounts.delete(state.account);
      return;
    }
    state.invoices = active;
  }

  private async pollAccount(state: AccountWatchState, now: number): Promise<void> {
    if (typeof this.feed.getPaymentsPage !== 'function') {
      // Legacy fallback when a caller only provides `getRecentPayments`.
      if (typeof this.feed.getRecentPayments !== 'function') return;
      try {
        const payments = await this.feed.getRecentPayments(state.account, this.pageLimit);
        for (const payment of payments) {
          await this.processRecord(state, payment, now);
        }
        state.consecutiveFailures = 0;
        state.nextPollEligibleAt = 0;
      } catch (error) {
        this.recordFailure(state, now, error);
      }
      return;
    }

    let cursor: string;
    try {
      cursor = await this.resolveCursor(state);
    } catch (error) {
      this.recordFailure(state, now, error);
      return;
    }

    let recoveredBeforeHistory = false;

    for (let pageIndex = 0; pageIndex < this.maxPagesPerPass; pageIndex += 1) {
      let page: PaymentPage;
      try {
        page = await this.feed.getPaymentsPage(state.account, {
          cursor,
          limit: this.pageLimit,
          order: 'asc',
        });
      } catch (error) {
        if (!recoveredBeforeHistory && isBeforeHistoryError(error)) {
          recoveredBeforeHistory = true;
          await this.cursorStore.deleteCursor(state.account);
          cursor = await this.deriveInitialCursor(
            state.account,
            state.oldestInvoiceCreatedAt,
          );
          await this.cursorStore.setCursor(state.account, cursor);
          continue;
        }
        this.recordFailure(state, now, error);
        return;
      }

      if (page.records.length === 0) {
        state.consecutiveFailures = 0;
        state.nextPollEligibleAt = 0;
        return;
      }

      // Process EVERY record in the batch BEFORE moving the persisted cursor forward.
      for (const record of page.records) {
        await this.processRecord(state, record, now);
      }

      const nextCursor =
        page.lastPagingToken ??
        page.records[page.records.length - 1]?.pagingToken;

      if (nextCursor && nextCursor !== cursor) {
        await this.cursorStore.setCursor(state.account, nextCursor);
        cursor = nextCursor;
      }

      state.consecutiveFailures = 0;
      state.nextPollEligibleAt = 0;

      if (!page.hasMore || !nextCursor) {
        return;
      }
    }
  }

  private recordFailure(state: AccountWatchState, now: number, error: unknown): void {
    state.consecutiveFailures += 1;
    const backoff = Math.min(
      this.initialBackoffMs * 2 ** (state.consecutiveFailures - 1),
      this.maxBackoffMs,
    );
    state.nextPollEligibleAt = now + backoff;
    console.error(
      `Horizon payment ingestion failed for seller ${state.account} (retry in ${backoff}ms):`,
      error,
    );
  }

  private async processRecord(
    state: AccountWatchState,
    payment: PaymentRecord,
    now: number,
  ): Promise<void> {
    // Ignore failed transactions and non-payment / outgoing operations while
    // still allowing the cursor to advance past them.
    if (payment.successful === false) return;
    if (
      payment.type &&
      payment.type !== 'payment' &&
      payment.type !== 'path_payment_strict_receive' &&
      payment.type !== 'path_payment_strict_send'
    ) {
      return;
    }
    if (payment.to !== state.account) return;

    for (const invoice of state.invoices) {
      if (invoice.status !== 'PENDING') continue;
      if (!assertInvoiceSettleable(invoice, now).ok) continue;

      // Idempotency guard: if this txHash was already recorded (for instance
      // before a crash prior to cursor persistence), do not apply it again.
      if (await this.store.getInvoiceByTxHash(payment.txHash)) continue;
      if (!amountsMatch(payment.amount, invoice.amount)) continue;

      const result = verifyInvoicePayment({
        txMemo: payment.memo,
        // Horizon always reports a memo type; a record without one cannot
        // prove its memo is text, so it is treated as no memo at all.
        txMemoType: payment.memoType ?? 'none',
        invoiceMemo: invoice.memo,
        paymentTo: payment.to,
        paymentToMuxed: payment.toMuxed,
        paymentToMuxedId: payment.toMuxedId,
        invoiceSellerPublicKey: invoice.sellerPublicKey,
        invoiceSellerMuxedAddress: invoice.sellerMuxedAddress,
        paymentSource: payment.from,
        paymentAmount: payment.amount,
        invoiceAmount: invoice.amount,
        paymentAsset: payment.assetCode,
        invoiceAssetCode: invoice.assetCode,
        paymentAssetIssuer: payment.assetIssuer,
        invoiceAssetIssuer: invoice.assetIssuer,
        paymentIsNative: payment.assetCode === 'XLM' && !payment.assetIssuer,
      });

      if (!result.ok) continue;
      if (!Number.isFinite(payment.ledger) || payment.ledger <= 0) continue;

      const updated = await this.store.markAsPaid(
        invoice.id,
        payment.txHash,
        payment.from,
        payment.ledger,
        payment.createdAt ? new Date(payment.createdAt) : undefined,
      );
      if (updated) {
        invoice.status = updated.status ?? 'PAID';
      } else {
        invoice.status = 'PAID';
      }
      console.log('Payment auto-confirmed:', {
        invoiceId: invoice.id,
        txHash: payment.txHash,
        payerPublicKey: payment.from,
      });
    }
  }
}

let activeIngester: PaymentIngester | null = null;

export function registerActivePaymentIngester(ingester: PaymentIngester | null): void {
  activeIngester = ingester;
}

/**
 * Notify the active ingester (if running) that pending invoices changed so
 * watched accounts and Horizon streams are refreshed immediately.
 */
export function notifyPaymentIngester(): void {
  if (!activeIngester) return;
  void activeIngester.refreshWatchedAccounts().catch(() => undefined);
}
