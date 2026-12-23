/**
 * pg-invoice-event-fanout.ts
 *
 * Carries invoice events between API instances that share one Postgres
 * database (issue #1259), so a browser streaming from instance A sees a
 * payment that instance B verified.
 *
 * Each locally made change is announced with `pg_notify`. The payload is kept
 * small (type, ids, time, origin): NOTIFY payloads are capped at 8000 bytes
 * and an invoice with many line items could exceed that. Receivers read the
 * invoice back from the shared database and republish it on their own bus,
 * marked with the remote origin so it is never forwarded again.
 *
 * The listener holds one dedicated connection outside the pool and reconnects
 * with backoff. Changes made while it is disconnected are not replayed;
 * clients of this instance resynchronise on their next reconnect (their event
 * ids from before still resolve, or they receive a reset and a snapshot).
 */

import { Client, type Notification } from 'pg';
import type { InvoiceEvent, InvoiceEventBus, InvoiceEventType, InvoiceLike } from './invoice-event-bus';
import { INVOICE_EVENT_TYPES } from './invoice-event-bus';
import logger, { errorFields } from '../utils/log';

export const INVOICE_EVENT_CHANNEL = 'quittance_invoice_events';

export interface FanoutMessage {
  origin: string;
  type: InvoiceEventType;
  invoiceId: string;
  at: string;
}

export interface PgFanoutDeps {
  bus: InvoiceEventBus;
  connectionString: string;
  /** Runs `SELECT pg_notify(...)`; normally the shared pool's `query`. */
  notify(sql: string, params: unknown[]): Promise<unknown>;
  loadInvoice(id: string): Promise<InvoiceLike | null | undefined>;
  /** Factory for the LISTEN connection (overridable in tests). */
  createClient?: (connectionString: string) => Client;
  channel?: string;
  ssl?: boolean | { rejectUnauthorized: boolean };
}

export function encodeFanoutMessage(event: InvoiceEvent): string {
  const message: FanoutMessage = {
    origin: event.origin,
    type: event.type,
    invoiceId: event.invoiceId,
    at: event.at.toISOString(),
  };
  return JSON.stringify(message);
}

export function decodeFanoutMessage(payload: string | undefined): FanoutMessage | null {
  if (!payload) return null;
  try {
    const value = JSON.parse(payload);
    if (
      value &&
      typeof value.origin === 'string' &&
      typeof value.invoiceId === 'string' &&
      typeof value.at === 'string' &&
      INVOICE_EVENT_TYPES.includes(value.type)
    ) {
      return value as FanoutMessage;
    }
  } catch {
    // Not ours; ignore.
  }
  return null;
}

/** Start publishing to and listening on the channel. Returns a stop function. */
export function startPgInvoiceEventFanout(deps: PgFanoutDeps): () => Promise<void> {
  const channel = deps.channel ?? INVOICE_EVENT_CHANNEL;
  // LISTEN takes an identifier, not a parameter; accept only a plain one.
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(channel)) {
    throw new Error(`Invalid notification channel name: ${channel}`);
  }
  const { bus } = deps;
  let stopped = false;
  let client: Client | null = null;
  let retryTimer: NodeJS.Timeout | null = null;
  let backoffMs = 1_000;
  // Invoice reads are async; chain them so events keep their NOTIFY order.
  let chain: Promise<void> = Promise.resolve();

  bus.setRemotePublisher((event) => {
    deps
      .notify('SELECT pg_notify($1, $2)', [channel, encodeFanoutMessage(event)])
      .catch((error) => logger.error('Invoice event NOTIFY failed', errorFields(error)));
  });

  const onNotification = (notification: Notification) => {
    if (notification.channel !== channel) return;
    const message = decodeFanoutMessage(notification.payload);
    if (!message || message.origin === bus.instanceId) return;
    chain = chain
      .then(async () => {
        const invoice = await deps.loadInvoice(message.invoiceId);
        if (!invoice || stopped) return;
        bus.publish(message.type, invoice, { origin: message.origin, at: new Date(message.at) });
      })
      .catch((error) => logger.error('Invoice event fan-in failed', errorFields(error)));
  };

  const scheduleReconnect = () => {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, backoffMs);
    retryTimer.unref?.();
    backoffMs = Math.min(backoffMs * 2, 30_000);
  };

  const connect = async () => {
    if (stopped) return;
    const next = deps.createClient
      ? deps.createClient(deps.connectionString)
      : new Client({ connectionString: deps.connectionString, ssl: deps.ssl });
    client = next;
    const lost = (error?: unknown) => {
      if (error) logger.error('Invoice event LISTEN connection lost', errorFields(error));
      next.removeAllListeners();
      if (client === next) client = null;
      void next.end().catch(() => undefined);
      scheduleReconnect();
    };
    next.on('notification', onNotification);
    next.on('error', lost);
    next.on('end', () => lost());
    try {
      await next.connect();
      await next.query(`LISTEN ${channel}`);
      backoffMs = 1_000;
    } catch (error) {
      lost(error);
    }
  };

  void connect();

  return async () => {
    stopped = true;
    bus.setRemotePublisher(null);
    if (retryTimer) clearTimeout(retryTimer);
    const current = client;
    client = null;
    if (current) {
      current.removeAllListeners();
      await current.end().catch(() => undefined);
    }
  };
}
