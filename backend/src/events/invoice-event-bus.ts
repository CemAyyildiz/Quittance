/**
 * invoice-event-bus.ts
 *
 * In-process publish/subscribe for invoice state changes (issue #1259).
 *
 * The store-level transition and settlement operations publish here the
 * moment an invoice changes; the server-sent event routes subscribe and push
 * the change to the pay page, the invoice page and the seller dashboard, so
 * none of them has to poll.
 *
 * Event ids are `<epoch>-<seq>`: `epoch` identifies this process (a restarted
 * or different API instance has a different one) and `seq` increases by one
 * per event published on this instance, including events fanned in from other
 * instances. A client resuming with an id from another epoch, or one older
 * than the bounded replay buffers, is told to refetch instead of being
 * silently handed a gap.
 *
 * This module imports nothing from storage so storage can import it.
 */

import { randomUUID } from 'crypto';
import logger, { errorFields } from '../utils/log';

export type InvoiceEventType =
  | 'created'
  | 'payment_recorded'
  | 'paid'
  | 'claimable'
  | 'refunded'
  | 'partially_refunded'
  | 'expired'
  | 'voided'
  | 'uncollectible'
  | 'extended'
  | 'anchored';

export const INVOICE_EVENT_TYPES: readonly InvoiceEventType[] = [
  'created',
  'payment_recorded',
  'paid',
  'claimable',
  'refunded',
  'partially_refunded',
  'expired',
  'voided',
  'uncollectible',
  'extended',
  'anchored',
];

/** The fields the bus itself needs; the rest of the invoice rides along. */
export interface InvoiceLike {
  id: string;
  sellerPublicKey: string;
  status?: string;
  expiresAt?: Date | string;
  anchoringTxHash?: string;
  payments?: unknown[];
  lineItems?: unknown[];
}

export interface InvoiceEvent {
  /** Local, strictly increasing sequence number. */
  seq: number;
  /** SSE event id: `<epoch>-<seq>`. */
  id: string;
  type: InvoiceEventType;
  invoiceId: string;
  sellerPublicKey: string;
  at: Date;
  /** Invoice as it was right after the change (a private copy). */
  invoice: InvoiceLike;
  /** Instance that made the change. */
  origin: string;
}

export type ReplayResult =
  | { ok: true; events: InvoiceEvent[] }
  | { ok: false; reason: 'invalid-id' | 'unknown-epoch' | 'buffer-exceeded' };

export interface PublishOptions {
  at?: Date;
  /** Instance that made the change; defaults to this one. */
  origin?: string;
}

export type InvoiceEventListener = (event: InvoiceEvent) => void;

/** Forwards a locally made change to other instances (Postgres NOTIFY). */
export type RemotePublisher = (event: InvoiceEvent) => void;

export interface InvoiceEventBusOptions {
  /** Events kept per invoice for Last-Event-ID replay. */
  perInvoiceBuffer?: number;
  /** Invoices with a replay buffer; least recently changed are dropped. */
  maxBufferedInvoices?: number;
  /** Events kept across all invoices for the seller stream's replay. */
  globalBuffer?: number;
}

function envInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function toTime(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const ms = value instanceof Date ? value.getTime() : new Date(value as string).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

/** A copy that later in-place mutations of the stored invoice cannot reach. */
function snapshotInvoice<T extends InvoiceLike>(invoice: T): T {
  return {
    ...invoice,
    ...(Array.isArray(invoice.payments)
      ? { payments: invoice.payments.map((p) => (p && typeof p === 'object' ? { ...p } : p)) }
      : {}),
    ...(Array.isArray(invoice.lineItems)
      ? { lineItems: invoice.lineItems.map((l) => (l && typeof l === 'object' ? { ...l } : l)) }
      : {}),
  };
}

const STATUS_EVENT: Record<string, InvoiceEventType | undefined> = {
  PAID: 'paid',
  CLAIMABLE: 'claimable',
  REFUNDED: 'refunded',
  PARTIALLY_REFUNDED: 'partially_refunded',
  EXPIRED: 'expired',
  CANCELLED: 'voided',
  UNCOLLECTIBLE: 'uncollectible',
};

/**
 * Event types implied by one store write, oldest-meaning first.
 *
 * A payment that completes the invoice is reported as `paid` alone; one that
 * leaves a balance is `payment_recorded`. Reviving an expired invoice by
 * extending it is `extended`, since the extension is what happened.
 */
export function deriveInvoiceEventTypes(
  before: InvoiceLike | undefined | null,
  after: InvoiceLike,
): InvoiceEventType[] {
  if (!before) return ['created'];

  const types: InvoiceEventType[] = [];
  const statusChanged = Boolean(after.status) && after.status !== before.status;
  const statusEvent = statusChanged ? STATUS_EVENT[after.status as string] : undefined;

  const paymentsBefore = Array.isArray(before.payments) ? before.payments.length : 0;
  const paymentsAfter = Array.isArray(after.payments) ? after.payments.length : 0;
  if (paymentsAfter > paymentsBefore && statusEvent !== 'paid') {
    types.push('payment_recorded');
  }

  if (statusEvent) types.push(statusEvent);

  const expiryBefore = toTime(before.expiresAt);
  const expiryAfter = toTime(after.expiresAt);
  if (expiryAfter !== undefined && expiryBefore !== expiryAfter) {
    types.push('extended');
  }

  if (after.anchoringTxHash && after.anchoringTxHash !== before.anchoringTxHash) {
    types.push('anchored');
  }

  return types;
}

interface InvoiceBuffer {
  events: InvoiceEvent[];
  /** Highest seq dropped from this buffer; resuming below it is a gap. */
  droppedThrough: number;
}

export class InvoiceEventBus {
  readonly instanceId: string = randomUUID();
  private epochValue: string = Date.now().toString(36);
  private seq = 0;
  private listeners = new Set<InvoiceEventListener>();
  private perInvoice = new Map<string, InvoiceBuffer>();
  /** Highest seq whose whole per-invoice buffer was dropped. */
  private evictedThrough = 0;
  private recent: InvoiceEvent[] = [];
  private recentDroppedThrough = 0;
  private remotePublisher: RemotePublisher | null = null;
  private readonly perInvoiceBuffer: number;
  private readonly maxBufferedInvoices: number;
  private readonly globalBuffer: number;

  constructor(options: InvoiceEventBusOptions = {}) {
    this.perInvoiceBuffer =
      options.perInvoiceBuffer ?? envInt('INVOICE_EVENT_BUFFER_PER_INVOICE', 50);
    this.maxBufferedInvoices =
      options.maxBufferedInvoices ?? envInt('INVOICE_EVENT_BUFFER_INVOICES', 5000);
    this.globalBuffer = options.globalBuffer ?? envInt('INVOICE_EVENT_BUFFER_GLOBAL', 2000);
  }

  get epoch(): string {
    return this.epochValue;
  }

  /** Sequence number of the newest event (0 before the first). */
  get headSeq(): number {
    return this.seq;
  }

  formatId(seq: number): string {
    return `${this.epochValue}-${seq}`;
  }

  parseId(raw: unknown): { epoch: string; seq: number } | null {
    if (typeof raw !== 'string') return null;
    const match = /^([0-9a-z]+)-(\d{1,15})$/.exec(raw.trim());
    if (!match) return null;
    return { epoch: match[1], seq: Number(match[2]) };
  }

  /**
   * Register the forwarder to other instances. Remote events are published
   * with an `origin` other than this instance and are never forwarded back.
   */
  setRemotePublisher(publisher: RemotePublisher | null): void {
    this.remotePublisher = publisher;
  }

  subscribe(listener: InvoiceEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  publish(type: InvoiceEventType, invoice: InvoiceLike, options: PublishOptions = {}): InvoiceEvent {
    this.seq += 1;
    const event: InvoiceEvent = {
      seq: this.seq,
      id: this.formatId(this.seq),
      type,
      invoiceId: invoice.id,
      sellerPublicKey: invoice.sellerPublicKey,
      at: options.at ?? new Date(),
      invoice: snapshotInvoice(invoice),
      origin: options.origin ?? this.instanceId,
    };

    this.remember(event);

    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        logger.error('Invoice event listener failed', errorFields(error));
      }
    }

    if (event.origin === this.instanceId && this.remotePublisher) {
      try {
        this.remotePublisher(event);
      } catch (error) {
        logger.error('Invoice event fan-out failed', errorFields(error));
      }
    }

    return event;
  }

  /** Publish every event implied by a store write. A no-op write publishes nothing. */
  publishChange(
    before: InvoiceLike | undefined | null,
    after: InvoiceLike | undefined | null,
    options: PublishOptions = {},
  ): InvoiceEvent[] {
    if (!after) return [];
    return deriveInvoiceEventTypes(before, after).map((type) =>
      this.publish(type, after, options),
    );
  }

  /**
   * Events after `lastEventId`, for one invoice or one seller, or the reason
   * they cannot be produced without a gap.
   */
  replay(
    lastEventId: string,
    scope: { invoiceId: string } | { sellerPublicKey: string },
  ): ReplayResult {
    const parsed = this.parseId(lastEventId);
    if (!parsed) return { ok: false, reason: 'invalid-id' };
    if (parsed.epoch !== this.epochValue || parsed.seq > this.seq) {
      return { ok: false, reason: 'unknown-epoch' };
    }
    const after = parsed.seq;

    if ('invoiceId' in scope) {
      const buffer = this.perInvoice.get(scope.invoiceId);
      if (!buffer) {
        return after < this.evictedThrough
          ? { ok: false, reason: 'buffer-exceeded' }
          : { ok: true, events: [] };
      }
      if (after < buffer.droppedThrough) return { ok: false, reason: 'buffer-exceeded' };
      return { ok: true, events: buffer.events.filter((e) => e.seq > after) };
    }

    if (after < this.recentDroppedThrough) return { ok: false, reason: 'buffer-exceeded' };
    return {
      ok: true,
      events: this.recent.filter(
        (e) => e.seq > after && e.sellerPublicKey === scope.sellerPublicKey,
      ),
    };
  }

  /** Forget everything and start a new epoch (tests only). */
  reset(): void {
    this.seq = 0;
    this.epochValue = (Date.now() + Math.floor(Math.random() * 1000)).toString(36);
    this.perInvoice.clear();
    this.recent = [];
    this.evictedThrough = 0;
    this.recentDroppedThrough = 0;
  }

  private remember(event: InvoiceEvent): void {
    let buffer = this.perInvoice.get(event.invoiceId);
    if (buffer) {
      // Re-insert so Map order tracks the least recently changed invoice.
      this.perInvoice.delete(event.invoiceId);
    } else {
      buffer = { events: [], droppedThrough: 0 };
    }
    buffer.events.push(event);
    while (buffer.events.length > this.perInvoiceBuffer) {
      buffer.droppedThrough = buffer.events.shift()!.seq;
    }
    this.perInvoice.set(event.invoiceId, buffer);

    while (this.perInvoice.size > this.maxBufferedInvoices) {
      const [oldestId, oldest] = this.perInvoice.entries().next().value as [string, InvoiceBuffer];
      const last = oldest.events[oldest.events.length - 1];
      this.evictedThrough = Math.max(this.evictedThrough, last ? last.seq : 0);
      this.perInvoice.delete(oldestId);
    }

    this.recent.push(event);
    while (this.recent.length > this.globalBuffer) {
      this.recentDroppedThrough = this.recent.shift()!.seq;
    }
  }
}

const invoiceEvents = new InvoiceEventBus();

export default invoiceEvents;
