/**
 * invoice-event-stream.ts
 *
 * Server-sent event endpoints for invoice changes (issue #1259).
 *
 *   GET /api/invoices/:id/events  public; one invoice, public DTO fields only
 *   GET /api/events               seller session (Bearer or ?access_token=);
 *                                 every invoice of that seller
 *
 * Wire format (text/event-stream):
 *
 *   retry: <ms>                          sent once, the reconnect hint
 *   event: snapshot  id: <epoch>-<seq>   the current state, on a fresh connect
 *   event: reset     data: {reason}      resume impossible; a snapshot follows
 *   event: invoice   id: <epoch>-<seq>   one change: {type, invoiceId, at, invoice}
 *   event: heartbeat data: {serverTime}  liveness only; carries no id
 *
 * A client that resumes with `Last-Event-ID` (the header EventSource sends on
 * reconnect, or `?lastEventId=` for clients that cannot set headers) is sent
 * only the events it missed. If that is impossible (an id from another
 * instance or a restart, or older than the bounded buffers) it receives
 * `reset` followed by a fresh `snapshot`, which is the "refetch" it needs.
 *
 * Errors (unknown invoice, missing seller, connection limits) are answered as
 * JSON before the response switches to the event content type.
 */

import type { Request, Response } from 'express';
import { Router } from 'express';
import invoiceEventsDefault, {
  type InvoiceEvent,
  type InvoiceEventBus,
  type InvoiceLike,
} from './invoice-event-bus';
import logger, { errorFields } from '../utils/log';

function envInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

export interface SseLimits {
  /** Open streams allowed from one client address. */
  maxPerClient: number;
  /** Open streams allowed on this instance. */
  maxTotal: number;
  /** Interval between heartbeat events. */
  heartbeatMs: number;
  /** Reconnect delay suggested to the browser. */
  retryMs: number;
  /** Bytes queued for one client before it is treated as stalled and dropped. */
  maxBufferedBytes: number;
}

export function defaultSseLimits(): SseLimits {
  return {
    maxPerClient: envInt('SSE_MAX_CONNECTIONS_PER_CLIENT', 8),
    maxTotal: envInt('SSE_MAX_CONNECTIONS', 1000),
    heartbeatMs: envInt('SSE_HEARTBEAT_MS', 15_000),
    retryMs: envInt('SSE_RETRY_MS', 3_000),
    maxBufferedBytes: envInt('SSE_MAX_BUFFERED_BYTES', 256 * 1024),
  };
}

export interface SseFrame {
  event?: string;
  id?: string;
  data: unknown;
}

export function formatSseFrame(frame: SseFrame): string {
  let out = '';
  if (frame.id) out += `id: ${frame.id}\n`;
  if (frame.event) out += `event: ${frame.event}\n`;
  // JSON.stringify never emits a raw newline, so one data line is enough.
  out += `data: ${JSON.stringify(frame.data)}\n\n`;
  return out;
}

class SseConnection {
  closed = false;
  private closeHandlers: Array<() => void> = [];

  constructor(
    readonly req: Request,
    readonly res: Response,
    readonly clientKey: string,
    private readonly maxBufferedBytes: number,
  ) {}

  /**
   * Queue a frame. A client that stops reading is closed rather than letting
   * its backlog grow; it reconnects with Last-Event-ID and catches up.
   */
  send(frame: SseFrame): void {
    this.write(formatSseFrame(frame));
  }

  write(chunk: string): void {
    if (this.closed) return;
    if (this.res.writableLength > this.maxBufferedBytes) {
      this.close();
      return;
    }
    this.res.write(chunk);
  }

  onClose(handler: () => void): void {
    if (this.closed) handler();
    else this.closeHandlers.push(handler);
  }

  /** Called once, whether we close or the client goes away. */
  markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    const handlers = this.closeHandlers;
    this.closeHandlers = [];
    for (const handler of handlers) {
      try {
        handler();
      } catch (error) {
        logger.error('SSE close handler failed', errorFields(error));
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.markClosed();
    this.res.end();
    // A stalled client may never drain; do not wait on it.
    this.res.socket?.destroySoon?.();
  }
}

export type OpenResult =
  | { ok: true; connection: SseConnection }
  | { ok: false; status: number; code: string; error: string };

/** Tracks every open stream on this instance: limits, heartbeats, shutdown. */
export class SseHub {
  private connections = new Set<SseConnection>();
  private perClient = new Map<string, number>();
  private heartbeat: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(readonly limits: SseLimits = defaultSseLimits()) {}

  get size(): number {
    return this.connections.size;
  }

  clientCount(clientKey: string): number {
    return this.perClient.get(clientKey) ?? 0;
  }

  /** Check limits and, if admitted, switch the response to an event stream. */
  open(req: Request, res: Response): OpenResult {
    if (this.shuttingDown) {
      return { ok: false, status: 503, code: 'SHUTTING_DOWN', error: 'Server is shutting down' };
    }
    const clientKey = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    if (this.connections.size >= this.limits.maxTotal) {
      return { ok: false, status: 503, code: 'TOO_MANY_STREAMS', error: 'Too many open event streams' };
    }
    if (this.clientCount(clientKey) >= this.limits.maxPerClient) {
      return {
        ok: false,
        status: 429,
        code: 'TOO_MANY_CLIENT_STREAMS',
        error: 'Too many open event streams from this client',
      };
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // nginx: never buffer this response, whatever the location config says.
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true);

    const connection = new SseConnection(req, res, clientKey, this.limits.maxBufferedBytes);
    this.connections.add(connection);
    this.perClient.set(clientKey, this.clientCount(clientKey) + 1);

    const release = () => {
      connection.markClosed();
      if (!this.connections.delete(connection)) return;
      const remaining = this.clientCount(clientKey) - 1;
      if (remaining > 0) this.perClient.set(clientKey, remaining);
      else this.perClient.delete(clientKey);
      if (this.connections.size === 0) this.stopHeartbeat();
    };
    connection.onClose(release);
    res.on('close', release);

    connection.write(`retry: ${this.limits.retryMs}\n\n`);
    this.startHeartbeat();
    return { ok: true, connection };
  }

  /** End every stream and refuse new ones. Clients reconnect elsewhere. */
  closeAll(): void {
    this.shuttingDown = true;
    for (const connection of [...this.connections]) connection.close();
    this.stopHeartbeat();
  }

  /** Accept streams again after closeAll (tests). */
  reopen(): void {
    this.shuttingDown = false;
  }

  private startHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      const frame = formatSseFrame({
        event: 'heartbeat',
        data: { serverTime: new Date().toISOString() },
      });
      for (const connection of [...this.connections]) connection.write(frame);
    }, this.limits.heartbeatMs);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }
}

/** Largest delay setTimeout accepts; longer expiries are left to the sweep. */
const MAX_TIMER_MS = 2_147_483_647;

export interface InvoiceEventRouteDeps<I extends InvoiceLike = InvoiceLike> {
  bus?: InvoiceEventBus;
  hub?: SseHub;
  getInvoice(id: string): Promise<I | null | undefined>;
  /** Expire the invoice if it is pending and past due; returns its current state. */
  expireIfDue(invoice: I): Promise<I>;
  toPublicDTO(invoice: I): unknown;
  toSellerDTO(invoice: I): unknown;
  getSellerSnapshot(sellerPublicKey: string): Promise<unknown>;
  /** The seller the request is authorised as, or null. */
  authenticateSeller(req: Request): string | null | Promise<string | null>;
}

function lastEventIdOf(req: Request): string | undefined {
  const header = req.header('last-event-id');
  if (header) return header;
  const query = req.query.lastEventId;
  return typeof query === 'string' && query ? query : undefined;
}

function refuse(res: Response, result: Extract<OpenResult, { ok: false }>): void {
  if (result.status === 429 || result.status === 503) res.setHeader('Retry-After', '5');
  res.status(result.status).json({ success: false, code: result.code, error: result.error });
}

/**
 * Wire a connection to the bus: subscribe first, then send the snapshot or the
 * replay, then the events that arrived meanwhile, each exactly once and in
 * order. Each event carries the whole invoice, so applying one twice is
 * harmless, but sequence numbers keep that from happening anyway.
 */
async function pump(
  bus: InvoiceEventBus,
  connection: SseConnection,
  lastEventId: string | undefined,
  scope: { invoiceId: string } | { sellerPublicKey: string },
  matches: (event: InvoiceEvent) => boolean,
  deliver: (event: InvoiceEvent) => void,
  sendSnapshot: (id: string) => Promise<void>,
): Promise<void> {
  let ready = false;
  let delivered = 0;
  const pending: InvoiceEvent[] = [];

  const push = (event: InvoiceEvent) => {
    if (event.seq <= delivered) return;
    delivered = event.seq;
    deliver(event);
  };

  const unsubscribe = bus.subscribe((event) => {
    if (connection.closed || !matches(event)) return;
    if (ready) push(event);
    else pending.push(event);
  });
  connection.onClose(unsubscribe);

  const head = bus.headSeq;
  const replay = lastEventId ? bus.replay(lastEventId, scope) : null;

  if (replay?.ok) {
    delivered = bus.parseId(lastEventId)!.seq;
    for (const event of replay.events) push(event);
  } else {
    if (replay && !replay.ok) {
      connection.send({ event: 'reset', data: { reason: replay.reason } });
    }
    await sendSnapshot(bus.formatId(head));
    delivered = Math.max(delivered, head);
  }

  ready = true;
  for (const event of pending) push(event);
}

export function createInvoiceEventRouter<I extends InvoiceLike>(
  deps: InvoiceEventRouteDeps<I>,
): { router: Router; hub: SseHub } {
  const bus = deps.bus ?? invoiceEventsDefault;
  const hub = deps.hub ?? new SseHub();
  const router = Router();

  router.get('/invoices/:id/events', async (req: Request, res: Response) => {
    const { id } = req.params;
    let invoice: I | null | undefined;
    try {
      invoice = await deps.getInvoice(id);
    } catch (error: any) {
      logger.error('Invoice event stream lookup failed', errorFields(error));
      return res.status(500).json({ success: false, error: 'Failed to open event stream' });
    }
    if (!invoice) {
      return res.status(404).json({
        success: false,
        code: 'INVOICE_NOT_FOUND',
        error: 'Invoice not found',
      });
    }

    const opened = hub.open(req, res);
    if (!opened.ok) return refuse(res, opened);
    const { connection } = opened;

    // While the invoice is pending, expire it at its deadline so watchers see
    // EXPIRED then, not at the next periodic sweep.
    let expiryTimer: NodeJS.Timeout | null = null;
    const scheduleExpiry = (current: InvoiceLike) => {
      if (expiryTimer) clearTimeout(expiryTimer);
      expiryTimer = null;
      if (connection.closed || current.status !== 'PENDING' || !current.expiresAt) return;
      const delay = new Date(current.expiresAt).getTime() - Date.now() + 1;
      if (!Number.isFinite(delay) || delay > MAX_TIMER_MS) return;
      expiryTimer = setTimeout(() => {
        void deps
          .getInvoice(id)
          .then((latest) => (latest ? deps.expireIfDue(latest) : latest))
          .catch((error) => logger.error('Stream expiry check failed', errorFields(error)));
      }, Math.max(delay, 0));
      expiryTimer.unref?.();
    };
    connection.onClose(() => {
      if (expiryTimer) clearTimeout(expiryTimer);
    });

    try {
      await pump(
        bus,
        connection,
        lastEventIdOf(req),
        { invoiceId: id },
        (event) => event.invoiceId === id,
        (event) => {
          const current = event.invoice as I;
          connection.send({
            id: event.id,
            event: 'invoice',
            data: {
              type: event.type,
              invoiceId: event.invoiceId,
              at: event.at.toISOString(),
              invoice: deps.toPublicDTO(current),
            },
          });
          scheduleExpiry(current);
        },
        async (snapshotId) => {
          const fresh = (await deps.getInvoice(id)) ?? invoice!;
          connection.send({
            id: snapshotId,
            event: 'snapshot',
            data: { invoice: deps.toPublicDTO(fresh), serverTime: new Date().toISOString() },
          });
          scheduleExpiry(fresh);
        },
      );
      // Nothing was replayed or changed: still arm the timer from what we know.
      if (!expiryTimer) scheduleExpiry((await deps.getInvoice(id)) ?? invoice);
    } catch (error) {
      logger.error('Invoice event stream failed', errorFields(error));
      connection.close();
    }
  });

  router.get('/events', async (req: Request, res: Response) => {
    const seller = await deps.authenticateSeller(req);
    if (!seller) {
      return res.status(401).json({
        success: false,
        code: 'SESSION_REQUIRED',
        error: 'A seller session is required for this stream',
      });
    }

    const opened = hub.open(req, res);
    if (!opened.ok) return refuse(res, opened);
    const { connection } = opened;

    try {
      await pump(
        bus,
        connection,
        lastEventIdOf(req),
        { sellerPublicKey: seller },
        (event) => event.sellerPublicKey === seller,
        (event) =>
          connection.send({
            id: event.id,
            event: 'invoice',
            data: {
              type: event.type,
              invoiceId: event.invoiceId,
              at: event.at.toISOString(),
              invoice: deps.toSellerDTO(event.invoice as I),
            },
          }),
        async (snapshotId) => {
          connection.send({
            id: snapshotId,
            event: 'snapshot',
            data: {
              sellerPublicKey: seller,
              ...((await deps.getSellerSnapshot(seller)) as object),
              serverTime: new Date().toISOString(),
            },
          });
        },
      );
    } catch (error) {
      logger.error('Seller event stream failed', errorFields(error));
      connection.close();
    }
  });

  return { router, hub };
}
