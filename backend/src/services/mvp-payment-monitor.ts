import {
  DEFAULT_POLL_INTERVAL_MS,
  PaymentIngester,
  registerActivePaymentIngester,
  type PaymentIngesterFeed,
  type PaymentIngesterOptions,
  type PaymentIngesterStore,
} from './payment-ingester';
import { getIngestCursorStore } from '../storage/storage-factory';
import {
  MemoryIngestCursorStore,
  type IngestCursorStore,
} from '../storage/ingest-cursor-store';

export type MvpPaymentStore = PaymentIngesterStore;
export type MvpPaymentFeed = PaymentIngesterFeed;

export const MVP_PAYMENT_POLL_INTERVAL_MS = DEFAULT_POLL_INTERVAL_MS;

export async function runMvpPaymentMonitorPass(
  store: MvpPaymentStore,
  feed: MvpPaymentFeed,
  now: number = Date.now(),
  limit: number = 50,
  cursorStore?: IngestCursorStore,
): Promise<void> {
  const ingester = new PaymentIngester(store, feed, {
    cursorStore: cursorStore ?? new MemoryIngestCursorStore(),
    pageLimit: limit,
    enableStreaming: false,
    now: () => now,
  });
  await ingester.runPass(now);
}

/**
 * Start the cursor-based payment ingester for the MVP server.
 *
 * Keeps the single `startMvpPaymentMonitor(invoiceService, stellarService)`
 * entry point in `backend/src/server-mvp.ts` while delegating all ingestion,
 * cursor persistence, live streaming, and fallback polling to `PaymentIngester`.
 */
export function startMvpPaymentMonitor(
  store: MvpPaymentStore,
  feed: MvpPaymentFeed,
  intervalMs: number = MVP_PAYMENT_POLL_INTERVAL_MS,
  options: Omit<PaymentIngesterOptions, 'pollIntervalMs'> = {},
): () => void {
  let ingester: PaymentIngester | null = null;
  let stopped = false;

  const startWithStore = (cursorStore: IngestCursorStore) => {
    if (stopped) return;
    ingester = new PaymentIngester(store, feed, {
      ...options,
      cursorStore,
      pollIntervalMs: intervalMs,
    });
    registerActivePaymentIngester(ingester);
    ingester.start();
  };

  if (options.cursorStore) {
    startWithStore(options.cursorStore);
  } else {
    void getIngestCursorStore()
      .then((cursorStore) => startWithStore(cursorStore))
      .catch((error) => {
        console.error('Failed to initialize ingest cursor store, falling back to memory:', error);
        startWithStore(new MemoryIngestCursorStore());
      });
  }

  return () => {
    stopped = true;
    if (ingester) {
      ingester.stop();
      registerActivePaymentIngester(null);
      ingester = null;
    }
  };
}
