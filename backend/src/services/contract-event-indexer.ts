/**
 * Contract event indexer for the receipt anchor contract (issue #1232).
 *
 * The contract in `contracts/quittance_receipt_hash` emits an `anchored` event
 * `(topics: ["anchored", seller, invoice_id], data: (digest, ledger))` on every
 * successful anchor. This indexer pages those events through Soroban RPC,
 * reconciles each one with the stored invoice, and advances a persisted cursor
 * only after the whole batch has been applied.
 *
 * Rules:
 * - disabled when no anchor contract id is configured;
 * - never overlaps itself (a concurrent `runOnce` joins the in-flight pass);
 * - matches an event to an invoice by id AND seller;
 * - writes `anchoringTxHash` through the invoice service only when the
 *   invoice is PAID and the claimed digest equals the canonical digest;
 * - records a mismatch finding and never touches the invoice when the digest
 *   differs;
 * - when the saved cursor is older than the RPC retention window, resumes
 *   from the oldest available ledger and records the gap;
 * - the explicit `POST /api/invoices/:id/anchor` route stays the fast path: an
 *   invoice that already carries the same anchoring tx hash is a no-op here.
 */
import { AnchorError, AnchorErrorCode, canonicalDigestMatches, computeCanonicalDigest } from '../utils/canonical-proof';
import { getConfig } from '../config/env';
import { getStorage } from '../storage/storage-factory';
import type { AnchorMismatchFinding } from '../storage/memory-storage';
import invoiceMemoryService from './invoice-memory.service';
import {
  SorobanRpcClient,
  decodeScVal,
  type GetEventsResponse,
  type SorobanEventRecord,
  type SorobanHealth,
} from './soroban-rpc-client';
import logger, { errorFields } from '../utils/log';

export const CONTRACT_EVENT_INDEXER_JOB = 'contract-event-indexer';
export const CONTRACT_EVENT_INDEXER_INTERVAL_MS = 15_000;
export const DEFAULT_EVENT_PAGE_LIMIT = 100;
/** Guard against a broken RPC cursor paging forever in one pass. */
const MAX_PAGES_PER_RUN = 1_000;
export const ANCHORED_EVENT_TOPIC = 'anchored';

export interface ContractEventRpc {
  getEvents(params: {
    startLedger: number;
    contractIds?: string[];
    topics?: string[][];
    limit?: number;
    cursor?: string;
    signal?: AbortSignal;
  }): Promise<GetEventsResponse>;
  getHealth?(signal?: AbortSignal): Promise<SorobanHealth>;
}

export interface DecodedAnchoredEvent {
  seller: string;
  invoiceId: string;
  digest: string;
  ledger: number;
  txHash: string;
  contractId?: string;
}

export interface RetentionGap {
  fromLedger: number;
  toLedger: number;
  resumedFromLedger: number;
  reason: 'rpc_retention_window';
  detectedAt: Date;
}

export type AnchorEventOutcome =
  | 'applied'
  | 'already_anchored'
  | 'mismatch'
  | 'skipped';

export interface IndexerPassResult {
  disabled: boolean;
  fetched: number;
  applied: number;
  alreadyAnchored: number;
  mismatches: number;
  skipped: number;
  gaps: number;
  cursor?: number;
}

export interface ContractEventIndexerOptions {
  contractId?: string;
  pageLimit?: number;
  now?: () => Date;
}

function digestToHex(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const hex = Buffer.from(value).toString('hex');
    return /^[0-9a-f]{64}$/.test(hex) ? hex : undefined;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(normalized) ? normalized : undefined;
  }
  return undefined;
}

function isRetentionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /startLedger|start ledger|too old|older than|outside.*range|ledger range|retention/i.test(
    message,
  );
}

/**
 * Decode one raw Soroban event into an `anchored` event, or null when it is
 * not an `anchored` event or has an unusable payload.
 */
export function parseAnchoredEvent(raw: SorobanEventRecord): DecodedAnchoredEvent | null {
  if (!Array.isArray(raw.topics) || raw.topics.length < 3) return null;
  const name = String(decodeScVal(raw.topics[0]) ?? '');
  if (name !== ANCHORED_EVENT_TOPIC) return null;
  const seller = String(decodeScVal(raw.topics[1]) ?? '');
  const invoiceId = String(decodeScVal(raw.topics[2]) ?? '');
  if (!seller || !invoiceId) return null;
  if (!raw.txHash || !/^[0-9a-fA-F]{64}$/.test(raw.txHash)) return null;

  const value = decodeScVal(raw.value);
  const tuple = Array.isArray(value) ? value : [];
  const digest = digestToHex(tuple[0]);
  if (!digest) return null;
  const ledgerValue = Number(tuple[1] ?? raw.ledger ?? 0);
  const ledger = Number.isFinite(ledgerValue) ? ledgerValue : raw.ledger;

  return {
    seller,
    invoiceId,
    digest,
    ledger,
    txHash: raw.txHash,
    contractId: raw.contractId,
  };
}

export class ContractEventIndexer {
  private readonly contractId: string | undefined;
  private readonly pageLimit: number;
  private readonly now: () => Date;
  private readonly gaps: RetentionGap[] = [];
  private inFlight: Promise<IndexerPassResult> | null = null;

  constructor(
    private readonly rpc: ContractEventRpc = new SorobanRpcClient(),
    options: ContractEventIndexerOptions = {},
  ) {
    this.contractId = options.contractId ?? getConfig().anchorContractId;
    this.pageLimit = options.pageLimit ?? DEFAULT_EVENT_PAGE_LIMIT;
    this.now = options.now ?? (() => new Date());
  }

  /** False when no anchor contract id is configured; the interval job is then off. */
  get enabled(): boolean {
    return Boolean(this.contractId);
  }

  /** Recorded retention-window gaps, oldest first. */
  getRetentionGaps(): RetentionGap[] {
    return this.gaps.map((gap) => ({ ...gap, detectedAt: new Date(gap.detectedAt) }));
  }

  /**
   * Run one indexing pass. A concurrent call joins the pass already running so
   * passes never overlap, even if the caller invokes this directly.
   */
  runOnce(signal?: AbortSignal): Promise<IndexerPassResult> {
    if (this.inFlight) return this.inFlight;
    const pass = this.runOnceInternal(signal).finally(() => {
      this.inFlight = null;
    });
    this.inFlight = pass;
    return pass;
  }

  private async runOnceInternal(signal?: AbortSignal): Promise<IndexerPassResult> {
    const result: IndexerPassResult = {
      disabled: !this.contractId,
      fetched: 0,
      applied: 0,
      alreadyAnchored: 0,
      mismatches: 0,
      skipped: 0,
      gaps: 0,
    };
    if (!this.contractId) return result;
    const contractId = this.contractId;
    const storage = await getStorage();
    const savedCursor = await storage.getEventCursor(contractId);
    let startLedger =
      savedCursor !== undefined ? savedCursor + 1 : await this.firstStartLedger(signal);
    let pageCursor: string | undefined;
    let lastProcessedLedger = savedCursor ?? 0;
    let latestLedger: number | undefined;

    for (let page = 0; page < MAX_PAGES_PER_RUN; page += 1) {
      let response: GetEventsResponse;
      try {
        response = await this.rpc.getEvents({
          startLedger,
          contractIds: [contractId],
          limit: this.pageLimit,
          ...(pageCursor ? { cursor: pageCursor } : {}),
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        // The saved cursor fell out of the RPC retention window. Resume from
        // the oldest available ledger and record the gap once.
        if (!pageCursor && isRetentionError(error)) {
          const oldest = await this.oldestAvailableLedger(error, signal);
          if (oldest !== undefined && oldest > startLedger) {
            const detectedAt = this.now();
            const gap: RetentionGap = {
              fromLedger: startLedger,
              toLedger: oldest - 1,
              resumedFromLedger: oldest,
              reason: 'rpc_retention_window',
              detectedAt,
            };
            this.gaps.push(gap);
            result.gaps += 1;
            logger.warn('Contract event cursor older than RPC retention window; recording gap', {
              contractId,
              fromLedger: gap.fromLedger,
              toLedger: gap.toLedger,
              resumedFromLedger: gap.resumedFromLedger,
            });
            startLedger = oldest;
            pageCursor = undefined;
            continue;
          }
        }
        throw error;
      }

      if (response.latestLedger !== undefined) latestLedger = response.latestLedger;
      const events = response.events ?? [];

      for (const raw of events) {
        result.fetched += 1;
        if (raw.ledger > lastProcessedLedger) lastProcessedLedger = raw.ledger;
        if (raw.contractId && raw.contractId !== contractId) {
          result.skipped += 1;
          continue;
        }
        if (raw.ledger < startLedger) {
          result.skipped += 1;
          continue;
        }
        const outcome = await this.applyEvent(raw, contractId);
        if (outcome === 'applied') result.applied += 1;
        else if (outcome === 'already_anchored') result.alreadyAnchored += 1;
        else if (outcome === 'mismatch') result.mismatches += 1;
        else result.skipped += 1;
      }

      const nextPageCursor = response.cursor;
      const pageFull = events.length >= this.pageLimit;
      if (pageFull && nextPageCursor && nextPageCursor !== pageCursor) {
        pageCursor = nextPageCursor;
        continue;
      }
      if (pageFull) {
        const nextStart = lastProcessedLedger + 1;
        if (nextStart > startLedger) {
          startLedger = nextStart;
          pageCursor = undefined;
          continue;
        }
      }
      // Final (non-full) page: everything through latestLedger was examined,
      // so the cursor may safely jump there even when there were no events.
      if (!pageFull && latestLedger !== undefined && latestLedger > lastProcessedLedger) {
        lastProcessedLedger = latestLedger;
      }
      break;
    }

    const advanced =
      (savedCursor === undefined && lastProcessedLedger > 0) ||
      (savedCursor !== undefined && lastProcessedLedger > savedCursor);
    if (advanced) {
      // Cursor is persisted only after every event in the batch was applied.
      await storage.setEventCursor(contractId, lastProcessedLedger);
      result.cursor = lastProcessedLedger;
    } else {
      result.cursor = savedCursor;
    }
    return result;
  }

  /** Apply one raw event to invoice state and return what happened. */
  private async applyEvent(raw: SorobanEventRecord, contractId: string): Promise<AnchorEventOutcome> {
    const parsed = parseAnchoredEvent(raw);
    if (!parsed) return 'skipped';

    const storage = await getStorage();
    const invoice = await storage.getInvoiceById(parsed.invoiceId);
    // Unknown invoice id: nothing to match.
    if (!invoice) return 'skipped';
    // Events are bound to the seller; another seller's event for the same id
    // must not touch this invoice.
    if (invoice.sellerPublicKey !== parsed.seller) return 'skipped';
    // Only a PAID invoice in the database may receive an anchoring tx hash.
    if (invoice.status !== 'PAID') return 'skipped';

    if (!canonicalDigestMatches(invoice, parsed.digest)) {
      let expectedDigest: string | undefined;
      try {
        expectedDigest = computeCanonicalDigest(invoice);
      } catch {
        expectedDigest = undefined;
      }
      const finding: AnchorMismatchFinding = {
        invoiceId: invoice.id,
        sellerPublicKey: parsed.seller,
        claimedDigest: parsed.digest,
        expectedDigest,
        txHash: parsed.txHash,
        ledger: parsed.ledger,
        contractId,
        detectedAt: raw.closedAt ? new Date(raw.closedAt) : this.now(),
      };
      await storage.recordAnchorMismatch(finding);
      logger.warn('Anchor event digest mismatch; invoice left unchanged', {
        invoiceId: invoice.id,
        txHash: parsed.txHash,
      });
      return 'mismatch';
    }

    // Fast path already recorded this anchor (or a replay after a restart).
    if (invoice.anchoringTxHash) {
      return invoice.anchoringTxHash.toLowerCase() === parsed.txHash.toLowerCase()
        ? 'already_anchored'
        : 'skipped';
    }

    try {
      await invoiceMemoryService.anchorProof(invoice.id, parsed.digest, parsed.txHash);
      return 'applied';
    } catch (error) {
      if (error instanceof AnchorError && error.code === AnchorErrorCode.ALREADY_ANCHORED) {
        const latest = await storage.getInvoiceById(invoice.id);
        return latest?.anchoringTxHash?.toLowerCase() === parsed.txHash.toLowerCase()
          ? 'already_anchored'
          : 'skipped';
      }
      // A race that moved the invoice out of PAID is a skip, not an indexer
      // failure; every other error propagates so the cursor does not advance.
      if (
        error instanceof AnchorError &&
        (error.code === AnchorErrorCode.INVOICE_NOT_PAID ||
          error.code === AnchorErrorCode.INVOICE_NOT_FOUND)
      ) {
        return 'skipped';
      }
      logger.error('Contract event indexer failed to apply anchor', {
        invoiceId: invoice.id,
        ...errorFields(error),
      });
      throw error;
    }
  }

  private async firstStartLedger(signal?: AbortSignal): Promise<number> {
    try {
      const health = await this.rpc.getHealth?.(signal);
      if (health?.oldestLedger && health.oldestLedger > 0) return health.oldestLedger;
      if (health?.latestLedger && health.latestLedger > 0) return health.latestLedger;
    } catch (error) {
      logger.warn('Could not read Soroban health before first event pass', errorFields(error));
    }
    return 1;
  }

  private async oldestAvailableLedger(
    error: unknown,
    signal?: AbortSignal,
  ): Promise<number | undefined> {
    try {
      const health = await this.rpc.getHealth?.(signal);
      if (health?.oldestLedger && health.oldestLedger > 0) return health.oldestLedger;
    } catch {
      // Fall back to parsing the RPC error message.
    }
    const message = error instanceof Error ? error.message : String(error ?? '');
    const patterns = [
      /oldest[^0-9]*(\d+)/i,
      /ledger range[^0-9]*(\d+)/i,
      /startLedger[^0-9]*(\d+)/i,
      /\[(\d+)\s*,\s*\d+\]/,
    ];
    for (const pattern of patterns) {
      const match = message.match(pattern);
      if (match) {
        const value = Number(match[1]);
        if (Number.isFinite(value) && value > 0) return value;
      }
    }
    return undefined;
  }
}

export default ContractEventIndexer;
