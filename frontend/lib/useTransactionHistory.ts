'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  mapHistoryPage,
  mapHistoryRecord,
  prependHistoryRows,
  type Transaction,
} from './transactionHistory';
import { invoiceApi } from './api';
import { server } from './stellar';

interface HistoryCacheEntry {
  rows: Transaction[];
  cursor: string | null;
  hasMore: boolean;
}

// Per-account page cache so switching views is instant. Only the current
// account is retained: switching accounts clears the previous cache (#1270).
let cacheAccount: string | null = null;
let cacheEntry: HistoryCacheEntry | null = null;

export function clearTransactionHistoryCache() {
  cacheAccount = null;
  cacheEntry = null;
}

/**
 * Cursor-paginated transaction history (#1270).
 *
 * One Horizon request per page (`join=transactions` embeds the parent
 * transaction, so memos need no N+1 follow-ups). New payments arriving on
 * the account stream are prepended without refetching.
 *
 * Seam for #1260 (shared resumable payments stream): when that lands, the
 * stream subscription below should be replaced by the shared per-account
 * stream; the prepend/dedupe contract stays the same.
 */
export function useTransactionHistory(publicKey: string, pageSize = 20) {
  const cached = cacheAccount === publicKey ? cacheEntry : null;
  const [rows, setRows] = useState<Transaction[]>(cached?.rows ?? []);
  const [loading, setLoading] = useState(!cached);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(cached?.hasMore ?? true);
  const cursorRef = useRef<string | null>(cached?.cursor ?? null);
  const inFlightRef = useRef(false);
  const accountRef = useRef(publicKey);

  const attachInvoices = useCallback(async (account: string, page: Transaction[]) => {
    const hashes = [...new Set(page.map((row) => row.hash).filter(Boolean))];
    if (hashes.length === 0 || typeof invoiceApi.lookupInvoices !== 'function') return page;
    try {
      const result = await invoiceApi.lookupInvoices(account, hashes);
      const byHash = result?.data ?? {};
      return page.map((row) => {
        const match = byHash[row.hash];
        return match ? { ...row, invoiceId: match.invoiceId, invoiceNumber: match.invoiceNumber } : row;
      });
    } catch {
      return page; // invoice links are enrichment; history still renders
    }
  }, []);

  const fetchPage = useCallback(async (account: string, cursor: string | null) => {
    let builder = server.payments().forAccount(account).order('desc').limit(pageSize).join('transactions');
    if (cursor) builder = builder.cursor(cursor);
    const page = await builder.call();
    const records = page.records ?? [];
    const mapped = await attachInvoices(account, mapHistoryPage(records, account));
    const nextCursor = records.length ? records[records.length - 1].paging_token ?? null : null;
    return { mapped, nextCursor, hasMore: records.length >= pageSize };
  }, [attachInvoices, pageSize]);

  const loadFirst = useCallback(async () => {
    if (!publicKey || inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    setError(null);
    try {
      const { mapped, nextCursor, hasMore: more } = await fetchPage(publicKey, null);
      if (accountRef.current !== publicKey) return;
      cursorRef.current = nextCursor;
      setRows(mapped);
      setHasMore(more);
      cacheAccount = publicKey;
      cacheEntry = { rows: mapped, cursor: nextCursor, hasMore: more };
    } catch (err: any) {
      if (accountRef.current === publicKey) {
        // Unfunded accounts have no history; Horizon 404s for them.
        if (err?.response?.status === 404) {
          setRows([]);
          setHasMore(false);
        } else {
          setError(err?.message || 'We could not load your transactions. Check your connection and try again.');
        }
      }
    } finally {
      inFlightRef.current = false;
      if (accountRef.current === publicKey) setLoading(false);
    }
  }, [fetchPage, publicKey]);

  const loadMore = useCallback(async () => {
    if (!publicKey || inFlightRef.current || !hasMore) return;
    inFlightRef.current = true;
    setLoadingMore(true);
    try {
      const { mapped, nextCursor, hasMore: more } = await fetchPage(publicKey, cursorRef.current);
      if (accountRef.current !== publicKey) return;
      cursorRef.current = nextCursor;
      setHasMore(more);
      setRows((existing) => {
        const merged = [...existing, ...mapped.filter((row) => !existing.some((e) => e.id === row.id))];
        cacheAccount = publicKey;
        cacheEntry = { rows: merged, cursor: nextCursor, hasMore: more };
        return merged;
      });
    } catch (err: any) {
      if (accountRef.current === publicKey) {
        setError(err?.message || 'We could not load older transactions.');
      }
    } finally {
      inFlightRef.current = false;
      if (accountRef.current === publicKey) setLoadingMore(false);
    }
  }, [fetchPage, hasMore, publicKey]);

  useEffect(() => {
    accountRef.current = publicKey;
    if (cacheAccount !== publicKey) {
      clearTransactionHistoryCache();
      cursorRef.current = null;
      setRows([]);
      setHasMore(true);
      void loadFirst();
    }
    // Live prepend from the account payments stream (seam for #1260).
    let close: (() => void) | undefined;
    try {
      close = server.payments().forAccount(publicKey).cursor('now').stream({
        onmessage: (record: any) => {
          const row = mapHistoryRecord(record, publicKey);
          if (!row || accountRef.current !== publicKey) return;
          setRows((existing) => prependHistoryRows(existing, [row]));
        },
        onerror: () => { /* refresh remains available */ },
      });
    } catch { /* stream unavailable in some environments */ }
    return () => { close?.(); };
  }, [publicKey]);

  return { rows, loading, loadingMore, error, hasMore, loadMore, refresh: loadFirst };
}
