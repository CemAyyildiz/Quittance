// Persistent webhook outbox, signing, retry worker and replay (issues #1257/#1258).
//
// Delivery is decoupled from invoice transitions through persisted outbox
// rows. Each row carries a stable event_id across retries, a lease owner while
// in flight, attempt logs, capped exponential backoff with jitter, and a
// dead-letter state after the retry horizon. No log line contains a secret.
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import logger, { errorFields } from '../utils/log';
import { getStorage } from '../storage/storage-factory';
import type { InvoiceStore } from '../storage/storage-factory';
import {
  buildLegacyOperatorWebhookFields,
  buildWebhookPayload,
  type WebhookEventPayload,
  type LegacyOperatorWebhookFields,
} from './webhook-payloads';
import { sendWebhookRequest } from './webhook-transport';
import {
  WEBHOOK_TEST_EVENT_TYPE,
  type WebhookAttemptLog,
  type WebhookDestination,
  type WebhookEventType,
  type WebhookOutboxInsert,
  type WebhookOutboxRow,
} from './webhook-types';
import { getConfig } from '../config/env';
import { metrics } from '../utils/metrics';
import { formatStroopsFixed, normalizeStroops } from '../utils/amount-compare';

export const WEBHOOK_SIGNATURE_HEADER = 'X-Quittance-Signature';
export const WEBHOOK_SIGNATURE_V1_HEADER = 'X-Quittance-Signature-V1';
export const WEBHOOK_SIGNATURE_VERSION_HEADER = 'X-Quittance-Signature-Version';
export const WEBHOOK_SIGNATURE_VERSION = 'v1';
export const WEBHOOK_EVENT_HEADER = 'X-Quittance-Event';
export const WEBHOOK_EVENT_ID_HEADER = 'X-Quittance-Event-Id';
export const WEBHOOK_ATTEMPT_HEADER = 'X-Quittance-Attempt';
export const WEBHOOK_TIMESTAMP_HEADER = 'X-Quittance-Timestamp';
export const WEBHOOK_EVENT = 'invoice.paid';

const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 500;
const REQUEST_TIMEOUT_MS = 5000;

/** The subset of an invoice the paid webhook reports. */
export interface WebhookInvoice {
  id: string;
  /** Integer stroops (legacy decimal number/string values are normalised). */
  amount: bigint | number | string;
  assetCode: string;
  memo: string;
  payerPublicKey?: string;
  paymentTxHash?: string;
}

export interface InvoicePaidWebhookPayload {
  invoiceId: string;
  /** Canonical 7-decimal amount string. */
  amount: string;
  /** Exact amount in integer stroops, as a decimal string. */
  amountStroops: string;
  asset: string;
  memo: string;
  payer: string;
  txHash: string;
}

interface WebhookConfig {
export interface WebhookConfig {
  url: string;
  secret: string;
}

export function buildInvoicePaidPayload(invoice: WebhookInvoice): InvoicePaidWebhookPayload {
  const stroops = normalizeStroops(invoice.amount);
  return {
    invoiceId: invoice.id,
    amount: formatStroopsFixed(stroops),
    amountStroops: stroops.toString(),
    asset: invoice.assetCode,
    memo: invoice.memo,
    payer: invoice.payerPublicKey ?? '',
    txHash: invoice.paymentTxHash ?? '',
  };
function maxPayloadBytes(): number {
  return getConfig().webhook.maxPayloadBytes;
}
function leaseMs(): number {
  return getConfig().webhook.leaseMs;
}
function requestTimeoutMs(): number {
  return getConfig().webhook.timeoutMs;
}
function maxResponseBytes(): number {
  return getConfig().webhook.maxResponseBytes;
}
function maxAttempts(): number {
  return getConfig().webhook.maxAttempts;
}
function baseBackoffMs(): number {
  return getConfig().webhook.retryBaseMs;
}
function maxBackoffMs(): number {
  return getConfig().webhook.maxBackoffMs;
}
function retryHorizonMs(): number {
  return getConfig().webhook.retryHorizonMs;
}
function autoDisableThreshold(): number {
  return getConfig().webhook.autoDisableFailures;
}

/**
 * Read the global operator webhook configuration. Returns null when delivery
 * is disabled: no URL means the operator webhook is off; a URL without a
 * secret is a misconfiguration and is logged as a warning.
 */
export function readWebhookConfig(): WebhookConfig | null {
  const config = getConfig();
  const url = config.webhookUrl;
  const secret = config.webhookSecret;
  if (!url || !secret) {
    return null;
  }
  return { url, secret };
}

/** Scheme v1: HMAC-SHA256 over `${timestamp}.${rawBody}`. */
export function computeWebhookSignature(
  body: string,
  secret: string,
  timestamp: string,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex');
}

/**
 * Build the X-Quittance-Signature value for one or more secrets. During secret
 * rotation both the current and previous secret produce a v1 signature:
 *   v1=<hex>,v1=<hex>
 */
export function buildWebhookSignatureHeader(
  body: string,
  secrets: string[],
  timestamp: string,
): string {
  return secrets
    .map((secret) => `${WEBHOOK_SIGNATURE_VERSION}=${computeWebhookSignature(body, secret, timestamp)}`)
    .join(',');
}

/** Legacy receiver signature: HMAC-SHA256 over the exact raw request body. */
export function buildLegacyWebhookSignatureHeader(body: string, secrets: string[]): string {
  return secrets
    .map((secret) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`)
    .join(',');
}

/** Omit timestamp for the legacy sha256 format; pass one for versioned v1. */
export function signWebhookBody(
  body: string,
  secret: string,
  timestamp?: string,
): string {
  if (timestamp === undefined) {
    return buildLegacyWebhookSignatureHeader(body, [secret]);
  }
  return `${WEBHOOK_SIGNATURE_VERSION}=${computeWebhookSignature(body, secret, timestamp)}`;
}

/** Verify a signature header against a raw body, timestamp and secret. */
export function verifyWebhookSignature(
  header: string | undefined,
  body: string,
  timestamp: string,
  secret: string,
): boolean {
  if (!header) return false;
  return header
    .split(',')
    .map((part) => part.trim())
    .some((part) => {
      const [version, value] = part.split('=');
      if (!value || !/^[0-9a-f]{64}$/i.test(value)) return false;
      const expected = version === 'sha256'
        ? createHmac('sha256', secret).update(body).digest('hex')
        : version === WEBHOOK_SIGNATURE_VERSION
          ? computeWebhookSignature(body, secret, timestamp)
          : null;
      if (!expected) return false;
      const actualBytes = Buffer.from(value, 'hex');
      const expectedBytes = Buffer.from(expected, 'hex');
      return actualBytes.length === expectedBytes.length
        && timingSafeEqual(actualBytes, expectedBytes);
    });
}

/** Signatures sent for a destination, including an active previous secret. */
export function activeDestinationSecrets(
  destination: Pick<
    WebhookDestination,
    'secret' | 'previousSecret' | 'previousSecretExpiresAt'
  >,
  now: Date = new Date(),
): string[] {
  const secrets = [destination.secret];
  if (
    destination.previousSecret &&
    destination.previousSecretExpiresAt &&
    destination.previousSecretExpiresAt.getTime() > now.getTime()
  ) {
    secrets.push(destination.previousSecret);
  }
  return secrets;
}

function requireOutboxStore(storage: InvoiceStore): InvoiceStore &
  Required<
    Pick<
      InvoiceStore,
      | 'enqueueWebhookDeliveries'
      | 'claimDueWebhookDeliveries'
      | 'completeWebhookDelivery'
      | 'recordWebhookAttempt'
      | 'listWebhookDestinations'
      | 'getWebhookDestinationById'
      | 'updateWebhookDestination'
    >
  > {
  if (
    !storage.enqueueWebhookDeliveries ||
    !storage.claimDueWebhookDeliveries ||
    !storage.completeWebhookDelivery ||
    !storage.recordWebhookAttempt
  ) {
    throw new Error('Webhook outbox is not supported by this storage backend');
  }
  return storage as any;
}

/**
 * Build outbox rows for an event type. One row is created per enabled
 * destination subscribed to the type; the global operator webhook receives a
 * row with destinationId null when WEBHOOK_URL/WEBHOOK_SECRET are configured.
 */
export async function prepareWebhookDeliveries(
  type: WebhookEventType | typeof WEBHOOK_TEST_EVENT_TYPE,
  invoice: any,
): Promise<WebhookOutboxInsert[]> {
  const storage = await getStorage();
  const targets: Array<{ destinationId: string | null }> = [];

  if (storage.listWebhookDestinations && invoice?.sellerPublicKey) {
    const destinations = await storage.listWebhookDestinations(invoice.sellerPublicKey);
    for (const destination of destinations) {
      if (destination.enabled && destination.eventTypes.includes(type)) {
        targets.push({ destinationId: destination.id });
      }
    }
  }

  if (type !== WEBHOOK_TEST_EVENT_TYPE) {
    const globalConfig = readWebhookConfig();
    if (globalConfig) {
      targets.push({ destinationId: null });
    }
  }

  if (targets.length === 0) return [];

  const eventId = randomUUID();
  const createdAt = new Date();

  return targets.map((target) => {
    const payload: WebhookEventPayload & Partial<LegacyOperatorWebhookFields> =
      buildWebhookPayload(type as any, invoice, eventId, createdAt);
    // Keep the legacy operator payload shape working for existing receivers:
    // the global WEBHOOK_URL webhook gets the flat invoice.paid fields at the
    // top level next to the versioned envelope.
    if (target.destinationId === null && type === 'invoice.paid') {
      Object.assign(payload, buildLegacyOperatorWebhookFields(invoice));
    }
    const body = JSON.stringify(payload);
    const oversized = Buffer.byteLength(body, 'utf8') > maxPayloadBytes();
    return {
      id: randomUUID(),
      eventId,
      type,
      payload: body,
      version: payload.version,
      sellerPublicKey: String(invoice.sellerPublicKey),
      invoiceId: invoice.id ? String(invoice.id) : undefined,
      destinationId: target.destinationId,
      status: oversized ? 'dead_letter' : 'pending',
      attempts: 0,
      createdAt,
      nextAttemptAt: createdAt,
      lastError: oversized ? 'payload_size_exceeded' : undefined,
      deadLetteredAt: oversized ? createdAt : undefined,
    };
  });
}

/** Persist an event's outbox rows. Used for non-payment transitions. */
export async function enqueueWebhookEvent(
  type: WebhookEventType,
  invoice: any,
): Promise<WebhookOutboxRow[]> {
  try {
    const rows = await prepareWebhookDeliveries(type, invoice);
    if (rows.length === 0) return [];
    const storage = requireOutboxStore(await getStorage());
    return await storage.enqueueWebhookDeliveries(rows);
  } catch (error) {
    logger.error('Failed to enqueue webhook event', {
      ...errorFields(error),
      type,
      invoiceId: invoice?.id,
    });
    return [];
  }
}

/**
 * Decide whether the next attempt should be retried or dead-lettered.
 * Uses capped exponential backoff with jitter over the retry horizon.
 */
export function decideRetry(
  attempts: number,
  createdAt: Date,
  now: Date = new Date(),
): { deadLetter: boolean; nextAttemptAt?: Date; delayMs?: number } {
  if (attempts >= maxAttempts()) {
    return { deadLetter: true };
  }
  const exponential = baseBackoffMs() * 2 ** Math.max(0, attempts - 1);
  const capped = Math.min(maxBackoffMs(), exponential);
  // Jitter in [capped/2, capped].
  const jittered = Math.max(1, Math.ceil(capped / 2 + Math.random() * (capped / 2)));
  const next = new Date(now.getTime() + jittered);
  if (next.getTime() > createdAt.getTime() + retryHorizonMs()) {
    return { deadLetter: true };
  }
  return { deadLetter: false, nextAttemptAt: next, delayMs: jittered };
}

function headersForDelivery(
  row: WebhookOutboxRow,
  secrets: string[],
  timestamp: string,
): Record<string, string> {
  return {
    'content-type': 'application/json',
    [WEBHOOK_SIGNATURE_HEADER.toLowerCase()]: buildLegacyWebhookSignatureHeader(row.payload, secrets),
    [WEBHOOK_SIGNATURE_V1_HEADER.toLowerCase()]: buildWebhookSignatureHeader(
      row.payload,
      secrets,
      timestamp,
    ),
    [WEBHOOK_SIGNATURE_VERSION_HEADER.toLowerCase()]: WEBHOOK_SIGNATURE_VERSION,
    [WEBHOOK_EVENT_HEADER.toLowerCase()]: row.type,
    [WEBHOOK_EVENT_ID_HEADER.toLowerCase()]: row.eventId,
    [WEBHOOK_ATTEMPT_HEADER.toLowerCase()]: String(row.attempts),
    [WEBHOOK_TIMESTAMP_HEADER.toLowerCase()]: timestamp,
  };
}

async function recordAttempt(
  storage: InvoiceStore,
  log: Omit<WebhookAttemptLog, 'id'>,
): Promise<void> {
  if (!storage.recordWebhookAttempt) return;
  try {
    await storage.recordWebhookAttempt({ id: randomUUID(), ...log });
  } catch (error) {
    logger.error('Failed to record webhook attempt', errorFields(error));
  }
}

async function failPermanently(
  storage: InvoiceStore & Required<Pick<InvoiceStore, 'completeWebhookDelivery' | 'recordWebhookAttempt'>>,
  row: WebhookOutboxRow,
  owner: string,
  reason: string,
  startedAt: Date,
  statusCode?: number,
): Promise<void> {
  const now = new Date();
  await recordAttempt(storage, {
    deliveryId: row.id,
    attemptNumber: row.attempts,
    attemptedAt: startedAt,
    outcome: 'failed',
    statusCode,
    error: reason,
    durationMs: now.getTime() - startedAt.getTime(),
  });
  await storage.completeWebhookDelivery(row.id, owner, {
    status: 'dead_letter',
    lastError: reason,
    deadLetteredAt: now,
  });
  logger.warn('Webhook delivery dead-lettered', {
    deliveryId: row.id,
    eventId: row.eventId,
    type: row.type,
    reason,
    attempts: row.attempts,
  });
}

async function deliverClaimedRow(
  rawStorage: InvoiceStore,
  row: WebhookOutboxRow,
  owner: string,
): Promise<void> {
  const storage = requireOutboxStore(rawStorage);
  const startedAt = new Date();

  const bodyBytes = Buffer.byteLength(row.payload, 'utf8');
  if (bodyBytes > maxPayloadBytes()) {
    await failPermanently(storage, row, owner, 'payload_size_exceeded', startedAt);
    return;
  }

  let url: string | undefined;
  let pinnedIp: string | undefined;
  let secrets: string[] = [];
  let destination: WebhookDestination | undefined;

  if (row.destinationId) {
    destination = await storage.getWebhookDestinationById(row.destinationId);
    if (!destination) {
      await failPermanently(storage, row, owner, 'destination_not_found', startedAt);
      return;
    }
    if (!destination.enabled) {
      await failPermanently(storage, row, owner, 'destination_disabled', startedAt);
      return;
    }
    url = destination.url;
    pinnedIp = destination.pinnedIp;
    secrets = activeDestinationSecrets(destination, startedAt);
  } else {
    const config = readWebhookConfig();
    if (!config) {
      // readWebhookConfig already logged the missing secret warning.
      await failPermanently(storage, row, owner, 'webhook_not_configured', startedAt);
      return;
    }
    url = config.url;
    secrets = [config.secret];
  }

  const timestamp = Math.floor(startedAt.getTime() / 1000).toString();
  let response: { ok: boolean; statusCode?: number; error?: string };
  try {
    response = await sendWebhookRequest({
      url,
      pinnedIp,
      headers: headersForDelivery(row, secrets, timestamp),
      body: row.payload,
      timeoutMs: requestTimeoutMs(),
      maxResponseBytes: maxResponseBytes(),
    });
  } catch (error) {
    response = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  const finishedAt = new Date();
  const durationMs = finishedAt.getTime() - startedAt.getTime();

  if (response.ok) {
    await recordAttempt(storage, {
      deliveryId: row.id,
      attemptNumber: row.attempts,
      attemptedAt: startedAt,
      outcome: 'delivered',
      statusCode: response.statusCode,
      durationMs,
    });
    await storage.completeWebhookDelivery(row.id, owner, {
      status: 'delivered',
      deliveredAt: finishedAt,
    });
    if (destination && destination.consecutiveFailures > 0) {
      await storage.updateWebhookDestination(destination.id, destination.sellerPublicKey, {
        consecutiveFailures: 0,
      });
    }
    logger.info('Webhook delivered', {
      deliveryId: row.id,
      eventId: row.eventId,
      type: row.type,
      attempt: row.attempts,
    });
    return;
  }

  const errorReason =
    response.error ||
    (response.statusCode
      ? `http_${response.statusCode}`
      : 'delivery_failed');

  await recordAttempt(storage, {
    deliveryId: row.id,
    attemptNumber: row.attempts,
    attemptedAt: startedAt,
    outcome: 'failed',
    statusCode: response.statusCode,
    error: errorReason,
    durationMs,
  });

  if (destination) {
    const failures = (destination.consecutiveFailures ?? 0) + 1;
    const updates: Partial<WebhookDestination> = { consecutiveFailures: failures };
    if (failures >= autoDisableThreshold() && destination.enabled) {
      updates.enabled = false;
      updates.autoDisabledAt = finishedAt;
      logger.warn('Webhook destination auto-disabled after failures', {
        destinationId: destination.id,
        failures,
      });
    }
    await storage.updateWebhookDestination(destination.id, destination.sellerPublicKey, updates);
  }

  const decision = decideRetry(row.attempts, new Date(row.createdAt), finishedAt);
  if (decision.deadLetter) {
    await storage.completeWebhookDelivery(row.id, owner, {
      status: 'dead_letter',
      lastError: errorReason,
      deadLetteredAt: finishedAt,
    });
    logger.error('Webhook delivery dead-lettered after retries', {
      deliveryId: row.id,
      eventId: row.eventId,
      type: row.type,
      attempts: row.attempts,
      error: errorReason,
    });
    return;
  }

  await storage.completeWebhookDelivery(row.id, owner, {
    status: 'pending',
    nextAttemptAt: decision.nextAttemptAt,
    lastError: errorReason,
  });
}

const inFlight = new Set<Promise<void>>();
let drainChain: Promise<void> = Promise.resolve();
let workerTimer: NodeJS.Timeout | null = null;
let workerTickRunning = false;
const workerOwner = `worker-${process.pid}-${randomUUID()}`;

function trackInFlight(task: Promise<void>): Promise<void> {
  inFlight.add(task);
  void task.finally(() => inFlight.delete(task));
  return task;
}

/**
 * Claim due rows with a lease and deliver them once. Serialized with other
 * in-process drains so the interval worker never overlaps itself.
 */
export async function processWebhookOutboxOnce(
  options: { limit?: number; owner?: string } = {},
): Promise<number> {
  const run = async (): Promise<number> => {
    const storage = requireOutboxStore(await getStorage());
    const owner = options.owner ?? workerOwner;
    const limit = options.limit ?? getConfig().webhook.batchSize;
    const rows = await storage.claimDueWebhookDeliveries(owner, limit, leaseMs());
    if (rows.length === 0) return 0;
    await Promise.all(
      rows.map((row) => trackInFlight(deliverClaimedRow(storage, row, owner))),
    );
    return rows.length;
  };
  const next = drainChain.then(run, run);
  drainChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** Start the background outbox worker. Safe to call more than once. */
export function startWebhookOutboxWorker(): void {
  if (workerTimer) return;
  const pollMs = getConfig().webhook.pollIntervalMs;
  workerTimer = setInterval(() => {
    if (workerTickRunning) return;
    workerTickRunning = true;
    processWebhookOutboxOnce()
      .catch((error) => logger.error('Webhook worker tick failed', errorFields(error)))
      .finally(() => {
        workerTickRunning = false;
      });
  }, pollMs);
  workerTimer.unref?.();
}

/** Stop claiming new rows and wait for in-flight deliveries to finish. */
export async function stopWebhookOutboxWorker(): Promise<void> {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
  await drainChain.catch(() => undefined);
  while (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }
}

/**
 * Compatibility wrapper: enqueue an invoice.paid event for the global target
 * (and any subscribed per-seller destinations). Delivery happens through the
 * outbox worker rather than an unpersisted fire-and-forget request.
 */
export function queueInvoicePaidWebhook(invoice: any): void {
  const task = enqueueWebhookEvent('invoice.paid', invoice)
    .then(() => undefined)
    .catch((error) => {
      logger.error('Paid-invoice webhook enqueue failed', {
        invoiceId: invoice?.id,
        ...errorFields(error),
      });
    });
  trackInFlight(task);
}

/** Compatibility wrapper retained for callers that still await a delivery. */
export async function deliverInvoicePaid(invoice: any): Promise<boolean> {
  const rows = await enqueueWebhookEvent('invoice.paid', invoice);
  if (rows.length === 0) return false;
  for (let i = 0; i < 20; i += 1) {
    const processed = await processWebhookOutboxOnce();
    if (processed === 0) break;
  }
  return true;
}

/**
 * Await queued work and drain currently due outbox rows. Rows scheduled for a
 * future retry are left pending; tests can shorten the backoff env vars to
 * exercise retries. Harmless in production.
 */
export async function waitForWebhookDeliveries(): Promise<void> {
  await drainChain.catch(() => undefined);
  while (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }
  for (let i = 0; i < 100; i += 1) {
    const processed = await processWebhookOutboxOnce();
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
    if (processed === 0) break;
  }
}

export type { WebhookAttemptLog, WebhookOutboxInsert, WebhookOutboxRow };
