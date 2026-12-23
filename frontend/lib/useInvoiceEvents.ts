'use client';

/**
 * useInvoiceEvents: live invoice changes from the API's server-sent event
 * streams (issue #1259), replacing the three-second polling loops.
 *
 * - Connects with EventSource and tracks the last event id. Every reconnect,
 *   whether after an error, a stalled connection or a hidden tab, resumes from
 *   that id, so the server replays what was missed or answers `reset` and a
 *   fresh `snapshot`.
 * - Reconnects itself with exponential backoff. EventSource gives up for good
 *   on an HTTP error (404, 429, 503), and a new EventSource never sends the
 *   old id, so reconnection is not left to the browser.
 * - Treats a connection with no traffic for `staleAfterMs` as dead (the server
 *   sends a heartbeat every 15 s). A laptop waking from sleep can otherwise
 *   hold a half-open socket that never errors.
 * - Closes the stream when the tab has been hidden for `hiddenGraceMs` and
 *   reconnects the moment it is visible again, so a tab left in the
 *   background for an hour holds no server connection.
 * - Falls back to slow polling only while the stream cannot be established
 *   (no EventSource, mock API, or `failuresBeforeFallback` attempts in a row
 *   that never opened), and keeps retrying the stream meanwhile.
 */

import { useEffect, useRef, useState } from 'react';

export type InvoiceEventType =
  | 'created'
  | 'payment_recorded'
  | 'paid'
  | 'refunded'
  | 'expired'
  | 'voided'
  | 'uncollectible'
  | 'extended'
  | 'anchored';

export interface InvoiceChangeEvent<I = any> {
  type: InvoiceEventType;
  invoiceId: string;
  at: string;
  invoice: I;
}

export type InvoiceEventsStatus = 'idle' | 'connecting' | 'open' | 'fallback';

export interface UseInvoiceEventsOptions<I = any, S = any> {
  /** Stream URL; null disables the stream (and polls if `poll` is given). */
  url: string | null;
  /** Off entirely: no stream, no polling. */
  enabled?: boolean;
  onSnapshot?: (snapshot: S) => void;
  onEvent?: (event: InvoiceChangeEvent<I>) => void;
  /** The server could not resume; a snapshot follows. */
  onReset?: (reason: string) => void;
  /** Slow-poll fetch used only while the stream is unavailable. */
  poll?: () => void | Promise<void>;
  pollIntervalMs?: number;
  failuresBeforeFallback?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  staleAfterMs?: number;
  hiddenGraceMs?: number;
}

export const DEFAULT_POLL_INTERVAL_MS = 30_000;

function withLastEventId(url: string, lastEventId: string | null): string {
  if (!lastEventId) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}lastEventId=${encodeURIComponent(lastEventId)}`;
}

function parse(data: unknown): any {
  if (typeof data !== 'string') return undefined;
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

export function useInvoiceEvents<I = any, S = any>(
  options: UseInvoiceEventsOptions<I, S>,
): { status: InvoiceEventsStatus } {
  const {
    url,
    enabled = true,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    failuresBeforeFallback = 3,
    initialBackoffMs = 1_000,
    maxBackoffMs = 30_000,
    staleAfterMs = 45_000,
    hiddenGraceMs = 60_000,
  } = options;
  const [status, setStatus] = useState<InvoiceEventsStatus>('idle');

  // Latest callbacks without reconnecting when a parent re-renders.
  const callbacks = useRef(options);
  callbacks.current = options;
  const hasPoll = Boolean(options.poll);

  useEffect(() => {
    if (!enabled) {
      setStatus('idle');
      return;
    }

    let disposed = false;
    let source: EventSource | null = null;
    let lastEventId: string | null = null;
    let failures = 0;
    let backoff = initialBackoffMs;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let staleTimer: ReturnType<typeof setTimeout> | null = null;
    let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let polling = false;
    let suspended = false;

    const hidden = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden';

    const runPoll = () => {
      if (disposed || hidden()) return;
      void Promise.resolve(callbacks.current.poll?.()).catch((error) =>
        console.error('Invoice fallback poll failed:', error),
      );
    };

    // `catchUp` polls at once: after failed attempts, changes may have been
    // missed. With no stream at all from the start, the page has just loaded
    // its data itself, so the first poll waits one interval.
    const startPolling = (catchUp: boolean) => {
      if (disposed) return;
      setStatus('fallback');
      if (polling || !hasPoll) return;
      polling = true;
      if (catchUp) runPoll();
      pollTimer = setInterval(runPoll, pollIntervalMs);
    };

    const stopPolling = () => {
      polling = false;
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
    };

    const clearStale = () => {
      if (staleTimer) clearTimeout(staleTimer);
      staleTimer = null;
    };

    const closeSource = () => {
      clearStale();
      if (source) {
        source.onopen = null;
        source.onerror = null;
        source.close();
      }
      source = null;
    };

    const scheduleReconnect = () => {
      if (disposed || suspended || reconnectTimer) return;
      const delay = backoff;
      backoff = Math.min(backoff * 2, maxBackoffMs);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const fail = () => {
      closeSource();
      failures += 1;
      if (failures >= failuresBeforeFallback) startPolling(true);
      else if (!polling) setStatus('connecting');
      scheduleReconnect();
    };

    const armStale = () => {
      clearStale();
      staleTimer = setTimeout(fail, staleAfterMs);
    };

    const connect = () => {
      if (disposed || suspended) return;
      closeSource();
      if (!url || typeof EventSource === 'undefined') {
        startPolling(false);
        return;
      }
      if (!polling) setStatus('connecting');

      const es = new EventSource(withLastEventId(url, lastEventId));
      source = es;
      armStale();

      const track = (event: MessageEvent) => {
        if (event.lastEventId) lastEventId = event.lastEventId;
        armStale();
      };

      es.onopen = () => {
        if (source !== es) return;
        failures = 0;
        backoff = initialBackoffMs;
        stopPolling();
        setStatus('open');
        armStale();
      };
      es.onerror = () => {
        if (source !== es) return;
        fail();
      };
      es.addEventListener('snapshot', (event) => {
        track(event as MessageEvent);
        const data = parse((event as MessageEvent).data);
        if (data !== undefined) callbacks.current.onSnapshot?.(data);
      });
      es.addEventListener('invoice', (event) => {
        track(event as MessageEvent);
        const data = parse((event as MessageEvent).data);
        if (data !== undefined) callbacks.current.onEvent?.(data);
      });
      es.addEventListener('reset', (event) => {
        track(event as MessageEvent);
        const data = parse((event as MessageEvent).data);
        callbacks.current.onReset?.(String(data?.reason ?? 'unknown'));
      });
      es.addEventListener('heartbeat', (event) => track(event as MessageEvent));
    };

    const onVisibility = () => {
      if (hidden()) {
        if (hiddenTimer) return;
        hiddenTimer = setTimeout(() => {
          hiddenTimer = null;
          suspended = true;
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = null;
          closeSource();
        }, hiddenGraceMs);
        return;
      }
      if (hiddenTimer) clearTimeout(hiddenTimer);
      hiddenTimer = null;
      if (suspended) {
        suspended = false;
        backoff = initialBackoffMs;
        connect();
      }
      // Catch up at once if polling was paused while hidden.
      if (polling) runPoll();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    connect();

    return () => {
      disposed = true;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (hiddenTimer) clearTimeout(hiddenTimer);
      stopPolling();
      closeSource();
    };
  }, [
    url,
    enabled,
    hasPoll,
    pollIntervalMs,
    failuresBeforeFallback,
    initialBackoffMs,
    maxBackoffMs,
    staleAfterMs,
    hiddenGraceMs,
  ]);

  return { status };
}

export default useInvoiceEvents;
