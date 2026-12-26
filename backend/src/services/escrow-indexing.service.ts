import { getStorage, type InvoiceStore } from '../storage/storage-factory';
import { parseEscrowEvents, processEscrowEvents } from '../utils/escrow-rpc';
import { SorobanRpcClient } from './soroban-rpc-client';

/** How often the background poller reads new escrow contract events. */
export const ESCROW_POLL_INTERVAL_MS = 15_000;
/** Ledgers read on the first pass (or after a restart) before a cursor exists. */
export const ESCROW_LOOKBACK_LEDGERS = 100;

type EscrowRpc = Pick<SorobanRpcClient, 'getEvents' | 'getLatestLedger'>;

function sameId(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

/**
 * Indexes escrow contract events into the invoice store.
 *
 * Settlement is idempotent: an event is matched to an invoice by its on-chain
 * invoice key, and a funded event only moves an invoice to ESCROWED once the
 * funded total reaches the invoice amount (partial funding by two payers
 * stays PENDING until the second contribution completes it).
 */
export class EscrowIndexingService {
  /** Pagination cursor kept by the background poller. */
  private cursor?: string;

  constructor(
    private readonly rpc: EscrowRpc = new SorobanRpcClient(),
    private readonly store?: InvoiceStore,
  ) {}

  resetCursor(): void {
    this.cursor = undefined;
  }

  private async processResponse(
    response: any,
    contractId: string,
    store: InvoiceStore,
  ): Promise<{ fetched: number; changed: number; skipped: number }> {
    const events = parseEscrowEvents(response);
    const matching = events.filter(
      (event) => event.contractId !== undefined && sameId(event.contractId, contractId),
    );
    const changed = await processEscrowEvents(store, matching);
    const fetched = Array.isArray(response?.events) ? response.events.length : 0;
    return {
      fetched,
      changed,
      skipped: Math.max(0, fetched - matching.length),
    };
  }

  async syncFromRpc(params: {
    contractId: string;
    startLedger: number;
    limit?: number;
  }): Promise<{ fetched: number; changed: number; skipped: number }> {
    const store = this.store ?? (await getStorage());
    const response = await this.rpc.getEvents({
      startLedger: params.startLedger,
      contractIds: [params.contractId],
      limit: params.limit,
    });
    return this.processResponse(response, params.contractId, store);
  }

  /**
   * One background poll pass. Uses the saved cursor when present; otherwise
   * starts a small lookback window from the latest ledger so recent events are
   * not missed after a restart.
   */
  async pollOnce(
    contractId: string,
    options: { limit?: number; maxPages?: number; lookbackLedgers?: number } = {},
  ): Promise<{ fetched: number; changed: number; skipped: number }> {
    const store = this.store ?? (await getStorage());
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 200);
    const maxPages = Math.max(options.maxPages ?? 5, 1);
    let fetched = 0;
    let changed = 0;
    let skipped = 0;
    let cursor = this.cursor;

    if (!cursor) {
      let startLedger: number | undefined = (options as { startLedger?: number }).startLedger;
      if (!startLedger) {
        const latest = await this.rpc.getLatestLedger();
        startLedger = Math.max(1, latest - (options.lookbackLedgers ?? ESCROW_LOOKBACK_LEDGERS));
      }
      const first = await this.rpc.getEvents({
        startLedger,
        contractIds: [contractId],
        limit,
      });
      const result = await this.processResponse(first, contractId, store);
      fetched += result.fetched;
      changed += result.changed;
      skipped += result.skipped;
      cursor = first.cursor ?? first.events[first.events.length - 1]?.pagingToken;
      if (!cursor || first.events.length < limit) {
        if (cursor) this.cursor = cursor;
        return { fetched, changed, skipped };
      }
    }

    for (let page = 0; page < maxPages && cursor; page += 1) {
      const response = await this.rpc.getEvents({
        cursor,
        contractIds: [contractId],
        limit,
      });
      const result = await this.processResponse(response, contractId, store);
      fetched += result.fetched;
      changed += result.changed;
      skipped += result.skipped;
      const nextCursor = response.cursor ?? response.events[response.events.length - 1]?.pagingToken;
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
      if (response.events.length < limit) break;
    }
    if (cursor) this.cursor = cursor;
    return { fetched, changed, skipped };
  }
}
