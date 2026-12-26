'use client';

/**
 * A small in-repo query cache for invoice server data (#1265).
 *
 * Why in-repo instead of a well-known library (e.g. TanStack Query)?
 * The surface this app needs is narrow — keyed caching, dedupe,
 * cancellation of superseded requests, stale-while-revalidate, retry
 * with backoff, optimistic updates with rollback, and clearing on wallet
 * account change — and the mock API mode must run through the
 * exact same hooks. Implementing that directly keeps a new dependency
 * (and its bundle/config surface) out of the frontend; the hook API
 * deliberately mirrors the familiar `useQuery`/`useMutation` shape so
 * swapping in a library later would be mechanical. This justification
 * belongs in the pull request description too.
 *
 * Semantics:
 * - Entries are keyed by a stable hash of the query key (see `keys.ts`;
 *   keys include the account scope, so data cannot leak across wallets).
 * - Concurrent fetches for one key dedupe onto a single request.
 * - A superseded request (forced refetch after invalidation, a key
 *   change such as a filter edit mid-flight, or an account switch) is
 *   aborted via `AbortSignal`, and a late response from a fetcher that
 *   ignores the signal is dropped instead of overwriting newer data.
 * - Stale data renders instantly and revalidates in the background
 *   (stale-while-revalidate); a failed revalidation keeps the stale data.
 * - Network/5xx failures retry with exponential backoff. A 404 is not
 *   retried and is cached briefly (`errorStaleTime`) so an unknown pay
 *   link does not hammer the API, while `refetch()` always retries.
 * - An account change clears the whole cache: the client subscribes to
 *   the wallet store's connected address and clears on any change.
 *   (When the single wallet/session store from #1264 lands, this can
 *   move to its account-scoped clearer registry; the behaviour — a
 *   synchronous clear on switch/disconnect — is the same.)
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useWalletStore } from '../store';
import type { QueryKey } from './keys';
import { errorStatus, isNotFoundError } from './types';

export type QueryStatus = 'pending' | 'success' | 'error';
export type Fetcher<T> = (_signal: AbortSignal) => Promise<T>;

export interface QuerySnapshot<T> {
  data: T | undefined;
  error: unknown;
  status: QueryStatus;
  isFetching: boolean;
  updatedAt: number;
}

export interface FetchOptions {
  staleTime?: number;
  /** Bypass freshness checks (but still dedupe an in-flight request). */
  force?: boolean;
  /** Abort and replace an in-flight request instead of deduping onto it. */
  supersede?: boolean;
  retry?: number;
  retryDelay?: (_attempt: number) => number;
  /** How long a cached error (e.g. pay-page 404) is served as-is. */
  errorStaleTime?: number;
}

export interface QueryClientOptions {
  staleTime?: number;
  gcTime?: number;
  retry?: number;
  retryDelay?: (_attempt: number) => number;
  errorStaleTime?: number;
}

const DEFAULT_STALE_TIME = 5_000;
const DEFAULT_GC_TIME = 5 * 60_000;
const DEFAULT_RETRY = 2;
const DEFAULT_ERROR_STALE_TIME = 10_000;

const defaultRetryDelay = (attempt: number): number => Math.min(500 * 2 ** attempt, 8_000);

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined';
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([name, entryValue]) => `${JSON.stringify(name)}:${stableStringify(entryValue)}`)
    .join(',')}}`;
}

export function hashQueryKey(key: QueryKey): string {
  return stableStringify(key);
}

interface Entry<T> {
  key: QueryKey;
  hash: string;
  data: T | undefined;
  error: unknown;
  status: QueryStatus;
  updatedAt: number;
  errorUpdatedAt: number;
  invalidated: boolean;
  isFetching: boolean;
  fetchId: number;
  controller: AbortController | null;
  promise: Promise<T> | null;
  fetcher: Fetcher<T> | null;
  fetchOptions: FetchOptions;
  gcTimer: ReturnType<typeof setTimeout> | null;
  snapshot: QuerySnapshot<T>;
}

/** A restorable copy of one entry, taken before an optimistic update. */
export interface EntrySnapshot {
  key: QueryKey;
  data: unknown;
  error: unknown;
  status: QueryStatus;
  updatedAt: number;
  invalidated: boolean;
}

function isRetryable(error: unknown): boolean {
  const status = errorStatus(error);
  // No HTTP status: a dropped/network request. 404 and other 4xx are
  // definitive answers and are never retried.
  return status === undefined || status >= 500 || status === 429;
}

function abortError(): Error {
  const error = new Error('Query request was superseded');
  error.name = 'AbortError';
  return error;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class QueryClient {
  private entries = new Map<string, Entry<unknown>>();
  private subscribers = new Map<string, Set<() => void>>();
  private readonly options: Required<QueryClientOptions>;
  private clearerRefCount = 0;
  private unregisterClearer: (() => void) | null = null;

  constructor(options: QueryClientOptions = {}) {
    this.options = {
      staleTime: options.staleTime ?? DEFAULT_STALE_TIME,
      gcTime: options.gcTime ?? DEFAULT_GC_TIME,
      retry: options.retry ?? DEFAULT_RETRY,
      retryDelay: options.retryDelay ?? defaultRetryDelay,
      errorStaleTime: options.errorStaleTime ?? DEFAULT_ERROR_STALE_TIME,
    };
  }

  /* ── Account-change clearing ─────────────────────────────────────── */

  /**
   * Watch the wallet store so an account change or disconnect clears
   * the cache synchronously — private contact fields cached for one
   * seller must never be served to the next wallet. Returns a dispose
   * function. Safe when the store module is mocked without `subscribe`
   * (page tests) — clearing then simply does not happen, and the
   * account-scoped keys still prevent cross-account reads.
   */
  registerAccountClearer(): () => void {
    this.clearerRefCount += 1;
    if (this.clearerRefCount === 1 && typeof useWalletStore?.subscribe === 'function') {
      let lastAddress = useWalletStore.getState().publicKey;
      this.unregisterClearer = useWalletStore.subscribe((state) => {
        if (state.publicKey !== lastAddress) {
          lastAddress = state.publicKey;
          this.clear();
        }
      });
    }
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.clearerRefCount = Math.max(0, this.clearerRefCount - 1);
      if (this.clearerRefCount === 0) {
        this.unregisterClearer?.();
        this.unregisterClearer = null;
      }
    };
  }

  /** Drop every entry and abort every in-flight request. */
  clear(): void {
    const hashes = [...this.entries.keys()];
    for (const entry of this.entries.values()) {
      entry.fetchId += 1;
      entry.controller?.abort();
      if (entry.gcTimer) clearTimeout(entry.gcTimer);
    }
    this.entries.clear();
    for (const hash of hashes) this.notify(hash);
  }

  /* ── Subscriptions ───────────────────────────────────────────────── */

  subscribe(key: QueryKey, listener: () => void): () => void {
    const hash = hashQueryKey(key);
    let listeners = this.subscribers.get(hash);
    if (!listeners) {
      listeners = new Set();
      this.subscribers.set(hash, listeners);
    }
    listeners.add(listener);
    const entry = this.entries.get(hash);
    if (entry?.gcTimer) {
      clearTimeout(entry.gcTimer);
      entry.gcTimer = null;
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) return;
      this.subscribers.delete(hash);
      const current = this.entries.get(hash);
      if (!current) return;
      // Nobody is looking at this key any more (filter changed, page
      // left): cancel a superseded in-flight request so its late
      // response can never land, then garbage-collect the entry later.
      if (current.isFetching) this.cancelEntry(current);
      this.scheduleGc(current);
    };
  }

  private subscriberCount(hash: string): number {
    return this.subscribers.get(hash)?.size ?? 0;
  }

  private notify(hash: string): void {
    for (const listener of [...(this.subscribers.get(hash) ?? [])]) {
      listener();
    }
  }

  private scheduleGc(entry: Entry<unknown>): void {
    if (entry.gcTimer) clearTimeout(entry.gcTimer);
    entry.gcTimer = setTimeout(() => {
      if (this.subscriberCount(entry.hash) === 0) {
        this.entries.delete(entry.hash);
      }
    }, this.options.gcTime);
    (entry.gcTimer as { unref?: () => void }).unref?.();
  }

  /* ── Entry access ────────────────────────────────────────────────── */

  private ensureEntry<T>(key: QueryKey): Entry<T> {
    const hash = hashQueryKey(key);
    let entry = this.entries.get(hash) as Entry<T> | undefined;
    if (!entry) {
      entry = {
        key,
        hash,
        data: undefined,
        error: null,
        status: 'pending',
        updatedAt: 0,
        errorUpdatedAt: 0,
        invalidated: false,
        isFetching: false,
        fetchId: 0,
        controller: null,
        promise: null,
        fetcher: null,
        fetchOptions: {},
        gcTimer: null,
        snapshot: {
          data: undefined,
          error: null,
          status: 'pending',
          isFetching: false,
          updatedAt: 0,
        },
      };
      this.entries.set(hash, entry as Entry<unknown>);
      if (this.subscriberCount(hash) === 0) {
        this.scheduleGc(entry as Entry<unknown>);
      }
    }
    return entry;
  }

  private publish(entry: Entry<unknown>): void {
    entry.snapshot = {
      data: entry.data,
      error: entry.error,
      status: entry.status,
      isFetching: entry.isFetching,
      updatedAt: entry.updatedAt,
    };
    this.notify(entry.hash);
  }

  getSnapshot<T>(key: QueryKey): QuerySnapshot<T> {
    return this.ensureEntry<T>(key).snapshot;
  }

  getQueryData<T>(key: QueryKey): T | undefined {
    return this.entries.get(hashQueryKey(key))?.data as T | undefined;
  }

  /** All cached keys matching a predicate (for scoped invalidation). */
  findKeys(predicate: (_key: QueryKey) => boolean): QueryKey[] {
    return [...this.entries.values()]
      .filter((entry) => predicate(entry.key))
      .map((entry) => entry.key);
  }

  /* ── Fetching ────────────────────────────────────────────────────── */

  fetchQuery<T>(key: QueryKey, fetcher: Fetcher<T>, options: FetchOptions = {}): Promise<T> {
    const entry = this.ensureEntry<T>(key);
    entry.fetcher = fetcher;
    entry.fetchOptions = options;

    if (entry.promise && entry.isFetching) {
      if (!options.supersede) return entry.promise;
      // Supersede: abort the previous request; its late response is
      // dropped by the fetchId check below.
      entry.fetchId += 1;
      entry.controller?.abort();
      entry.promise = null;
      entry.isFetching = false;
    }

    if (!options.force) {
      const staleTime = options.staleTime ?? this.options.staleTime;
      if (
        entry.status === 'success' &&
        !entry.invalidated &&
        Date.now() - entry.updatedAt < staleTime
      ) {
        return Promise.resolve(entry.data as T);
      }
      const errorStaleTime = options.errorStaleTime ?? this.options.errorStaleTime;
      if (
        entry.status === 'error' &&
        entry.data === undefined &&
        !entry.invalidated &&
        isNotFoundError(entry.error) &&
        Date.now() - entry.errorUpdatedAt < errorStaleTime
      ) {
        // Briefly cached not-found (unknown pay link); refetch() forces.
        return Promise.reject(entry.error);
      }
    }

    const fetchId = entry.fetchId + 1;
    entry.fetchId = fetchId;
    const controller = new AbortController();
    entry.controller = controller;
    entry.isFetching = true;
    this.publish(entry as Entry<unknown>);

    const retry = options.retry ?? this.options.retry;
    const retryDelay = options.retryDelay ?? this.options.retryDelay;

    const promise = (async (): Promise<T> => {
      let attempt = 0;
      for (;;) {
        try {
          // Race the fetcher against the abort signal so a superseded
          // request settles promptly even if the fetcher ignores it.
          const data = await Promise.race([
            fetcher(controller.signal),
            new Promise<never>((_resolve, reject) => {
              if (controller.signal.aborted) {
                reject(abortError());
                return;
              }
              controller.signal.addEventListener('abort', () => reject(abortError()), {
                once: true,
              });
            }),
          ]);
          if (entry.fetchId !== fetchId) return data; // superseded: drop
          entry.data = data;
          entry.error = null;
          entry.status = 'success';
          entry.updatedAt = Date.now();
          entry.invalidated = false;
          entry.isFetching = false;
          entry.promise = null;
          entry.controller = null;
          this.publish(entry as Entry<unknown>);
          return data;
        } catch (error) {
          if (entry.fetchId !== fetchId || controller.signal.aborted) {
            throw abortError();
          }
          if (attempt < retry && isRetryable(error)) {
            const delay = retryDelay(attempt);
            attempt += 1;
            await sleep(delay, controller.signal).catch(() => {
              throw abortError();
            });
            if (entry.fetchId !== fetchId) throw abortError();
            continue;
          }
          entry.error = error;
          entry.errorUpdatedAt = Date.now();
          // A failed background revalidation keeps serving stale data.
          if (entry.data === undefined) entry.status = 'error';
          entry.isFetching = false;
          entry.promise = null;
          entry.controller = null;
          this.publish(entry as Entry<unknown>);
          throw error;
        }
      }
    })();

    entry.promise = promise;
    // Callers may ignore the returned promise (hooks read the snapshot);
    // attaching a handler keeps that from surfacing as unhandled.
    promise.catch(() => undefined);
    return promise;
  }

  private cancelEntry(entry: Entry<unknown>): void {
    entry.fetchId += 1;
    entry.controller?.abort();
    entry.controller = null;
    entry.promise = null;
    entry.isFetching = false;
    this.publish(entry);
  }

  cancelQueries(predicate: (_key: QueryKey) => boolean): void {
    for (const entry of this.entries.values()) {
      if (entry.isFetching && predicate(entry.key)) {
        this.cancelEntry(entry);
      }
    }
  }

  /* ── Writing ─────────────────────────────────────────────────────── */

  setQueryData<T>(key: QueryKey, updater: T | ((_previous: T | undefined) => T)): T {
    const entry = this.ensureEntry<T>(key);
    const data =
      typeof updater === 'function'
        ? (updater as (_previous: T | undefined) => T)(entry.data)
        : updater;
    entry.data = data;
    entry.error = null;
    entry.status = 'success';
    entry.updatedAt = Date.now();
    entry.invalidated = false;
    this.publish(entry as Entry<unknown>);
    return data;
  }

  /**
   * Apply an optimistic update to every matching entry that already has
   * data. Returns snapshots for rollback if the mutation fails.
   */
  updateWhere<T>(
    predicate: (_key: QueryKey) => boolean,
    updater: (_previous: T, _key: QueryKey) => T,
  ): EntrySnapshot[] {
    const snapshots: EntrySnapshot[] = [];
    for (const entry of this.entries.values()) {
      if (entry.data === undefined || !predicate(entry.key)) continue;
      snapshots.push({
        key: entry.key,
        data: entry.data,
        error: entry.error,
        status: entry.status,
        updatedAt: entry.updatedAt,
        invalidated: entry.invalidated,
      });
      entry.data = updater(entry.data as T, entry.key);
      this.publish(entry);
    }
    return snapshots;
  }

  /** Undo optimistic updates taken with {@link updateWhere}. */
  rollback(snapshots: EntrySnapshot[]): void {
    for (const snapshot of snapshots) {
      const entry = this.entries.get(hashQueryKey(snapshot.key));
      if (!entry) continue;
      entry.data = snapshot.data;
      entry.error = snapshot.error;
      entry.status = snapshot.status;
      entry.updatedAt = snapshot.updatedAt;
      entry.invalidated = snapshot.invalidated;
      this.publish(entry);
    }
  }

  /**
   * Mark matching entries stale. Entries with active subscribers
   * revalidate immediately (superseding any pre-invalidation request);
   * inactive ones revalidate on next mount. Resolves once the active
   * refetches settle, successfully or not.
   */
  async invalidateWhere(predicate: (_key: QueryKey) => boolean): Promise<void> {
    const refetches: Promise<unknown>[] = [];
    for (const entry of [...this.entries.values()]) {
      if (!predicate(entry.key)) continue;
      entry.invalidated = true;
      this.publish(entry);
      if (this.subscriberCount(entry.hash) > 0 && entry.fetcher) {
        refetches.push(
          this.fetchQuery(entry.key, entry.fetcher, {
            ...entry.fetchOptions,
            force: true,
            supersede: true,
          }).catch(() => undefined),
        );
      }
    }
    await Promise.all(refetches);
  }
}

/* ── React bindings ──────────────────────────────────────────────────── */

const QueryClientContext = createContext<QueryClient | null>(null);

/**
 * The app-wide cache. The root layout provides it explicitly; hooks fall
 * back to it when rendered without a provider (component tests), so a
 * mutation and the list it invalidates always share one cache.
 */
export const defaultQueryClient = new QueryClient();
defaultQueryClient.registerAccountClearer();

export function QueryProvider({ client, children }: { client?: QueryClient; children: ReactNode }) {
  const [ownedClient] = useState(() => client ?? defaultQueryClient);
  useEffect(() => ownedClient.registerAccountClearer(), [ownedClient]);
  return <QueryClientContext.Provider value={ownedClient}>{children}</QueryClientContext.Provider>;
}

export function useQueryClient(): QueryClient {
  return useContext(QueryClientContext) ?? defaultQueryClient;
}

export interface UseQueryOptions<T> {
  key: QueryKey;
  fetcher: Fetcher<T>;
  enabled?: boolean;
  staleTime?: number;
  retry?: number;
  retryDelay?: (_attempt: number) => number;
  errorStaleTime?: number;
  /**
   * Background revalidation cadence (replaces per-page reload timers).
   * `false` disables it; a function may derive it from the data, e.g.
   * poll only while an invoice is PENDING. Ticks are skipped while the
   * tab is hidden.
   */
  refetchInterval?: number | false | ((_data: T | undefined) => number | false);
}

export interface UseQueryResult<T> {
  data: T | undefined;
  error: unknown;
  status: QueryStatus | 'idle';
  /** First load with nothing cached to show yet. */
  isLoading: boolean;
  isFetching: boolean;
  isError: boolean;
  isSuccess: boolean;
  /** Force a revalidation, bypassing freshness and cached errors. */
  refetch: () => Promise<T | undefined>;
}

export function useQuery<T>(options: UseQueryOptions<T>): UseQueryResult<T> {
  const client = useQueryClient();
  const { key, enabled = true, staleTime, retry, errorStaleTime } = options;
  const hash = hashQueryKey(key);

  const fetcherRef = useRef(options.fetcher);
  fetcherRef.current = options.fetcher;
  const retryDelayRef = useRef(options.retryDelay);
  retryDelayRef.current = options.retryDelay;

  const subscribe = useCallback(
    (listener: () => void) => client.subscribe(key, listener),
    // `key` identity changes every render; its hash is the real identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, hash],
  );
  const getSnapshot = useCallback(
    () => client.getSnapshot<T>(key),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, hash],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const refetch = useCallback(async (): Promise<T | undefined> => {
    try {
      return await client.fetchQuery(key, fetcherRef.current, {
        force: true,
        staleTime,
        retry,
        retryDelay: retryDelayRef.current,
        errorStaleTime,
      });
    } catch {
      return undefined;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, hash, staleTime, retry, errorStaleTime]);

  useEffect(() => {
    if (!enabled) return;
    void client
      .fetchQuery(key, fetcherRef.current, {
        staleTime,
        retry,
        retryDelay: retryDelayRef.current,
        errorStaleTime,
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, hash, enabled, staleTime, retry, errorStaleTime]);

  const interval =
    typeof options.refetchInterval === 'function'
      ? options.refetchInterval(snapshot.data)
      : options.refetchInterval;
  useEffect(() => {
    if (!enabled || !interval || interval <= 0) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void refetch();
    }, interval);
    return () => clearInterval(timer);
  }, [enabled, interval, refetch]);

  return {
    data: snapshot.data,
    error: snapshot.error,
    status: enabled ? snapshot.status : 'idle',
    isLoading: enabled && snapshot.data === undefined && snapshot.status === 'pending',
    isFetching: snapshot.isFetching,
    isError: snapshot.status === 'error',
    isSuccess: snapshot.status === 'success',
    refetch,
  };
}

export interface UseMutationOptions<TData, TVariables, TContext> {
  mutationFn: (_variables: TVariables) => Promise<TData>;
  onMutate?: (_variables: TVariables) => Promise<TContext> | TContext;
  onSuccess?: (_data: TData, _variables: TVariables, _context: TContext) => Promise<void> | void;
  onError?: (
    _error: unknown,
    _variables: TVariables,
    _context: TContext | undefined,
  ) => Promise<void> | void;
  onSettled?: (
    _data: TData | undefined,
    _error: unknown,
    _variables: TVariables,
    _context: TContext | undefined,
  ) => Promise<void> | void;
}

export interface UseMutationResult<TData, TVariables> {
  mutateAsync: (_variables: TVariables) => Promise<TData>;
  mutate: (_variables: TVariables) => void;
  isPending: boolean;
  error: unknown;
  data: TData | undefined;
  status: 'idle' | 'pending' | 'success' | 'error';
  reset: () => void;
}

export function useMutation<TData, TVariables, TContext = unknown>(
  options: UseMutationOptions<TData, TVariables, TContext>,
): UseMutationResult<TData, TVariables> {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [state, setState] = useState<{
    status: UseMutationResult<TData, TVariables>['status'];
    error: unknown;
    data: TData | undefined;
  }>({ status: 'idle', error: null, data: undefined });

  const mutateAsync = useCallback(async (variables: TVariables): Promise<TData> => {
    const current = optionsRef.current;
    setState({ status: 'pending', error: null, data: undefined });
    let context: TContext | undefined;
    try {
      context = current.onMutate ? await current.onMutate(variables) : (undefined as TContext);
      const data = await current.mutationFn(variables);
      await current.onSuccess?.(data, variables, context as TContext);
      setState({ status: 'success', error: null, data });
      await current.onSettled?.(data, null, variables, context);
      return data;
    } catch (error) {
      await current.onError?.(error, variables, context);
      setState({ status: 'error', error, data: undefined });
      await current.onSettled?.(undefined, error, variables, context);
      throw error;
    }
  }, []);

  const mutate = useCallback(
    (variables: TVariables) => {
      void mutateAsync(variables).catch(() => undefined);
    },
    [mutateAsync],
  );

  const reset = useCallback(() => {
    setState({ status: 'idle', error: null, data: undefined });
  }, []);

  return {
    mutateAsync,
    mutate,
    isPending: state.status === 'pending',
    error: state.error,
    data: state.data,
    status: state.status,
    reset,
  };
}
