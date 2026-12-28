// Shared webhook types for the persistent outbox and per-seller destinations
// (issues #1257 and #1258).

export const WEBHOOK_EVENT_TYPES = [
  'invoice.created',
  'invoice.partially_paid',
  'invoice.paid',
  'invoice.refunded',
  'invoice.expired',
  'invoice.voided',
  'invoice.uncollectible',
] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export const WEBHOOK_TEST_EVENT_TYPE = 'webhook.test';
export const WEBHOOK_PAYLOAD_VERSION = 1;

export type WebhookDeliveryStatus =
  | 'pending'
  | 'leased'
  | 'delivered'
  | 'dead_letter';

export type WebhookAttemptOutcome = 'delivered' | 'failed';

/** A persisted webhook delivery row in the outbox. */
export interface WebhookOutboxRow {
  id: string;
  eventId: string;
  type: string;
  payload: string;
  version: number;
  sellerPublicKey: string;
  invoiceId?: string;
  /** Null/undefined targets the global operator webhook from WEBHOOK_URL. */
  destinationId?: string | null;
  status: WebhookDeliveryStatus;
  /** Number of delivery attempts claimed so far (also the attempt header). */
  attempts: number;
  createdAt: Date;
  nextAttemptAt: Date;
  leaseOwner?: string;
  leaseExpiresAt?: Date;
  lastError?: string;
  deliveredAt?: Date;
  deadLetteredAt?: Date;
}

/** Input shape for inserting one outbox row. */
export interface WebhookOutboxInsert {
  id?: string;
  eventId: string;
  type: string;
  payload: string;
  version?: number;
  sellerPublicKey: string;
  invoiceId?: string;
  destinationId?: string | null;
  status?: WebhookDeliveryStatus;
  attempts?: number;
  createdAt?: Date;
  nextAttemptAt?: Date;
  lastError?: string;
  deadLetteredAt?: Date;
  leaseOwner?: string;
  leaseExpiresAt?: Date;
  deliveredAt?: Date;
}

/** One delivery attempt log row. */
export interface WebhookAttemptLog {
  id: string;
  deliveryId: string;
  attemptNumber: number;
  attemptedAt: Date;
  outcome: WebhookAttemptOutcome;
  statusCode?: number;
  error?: string;
  durationMs?: number;
}

/** A per-seller webhook destination. Secrets never appear in list responses. */
export interface WebhookDestination {
  id: string;
  sellerPublicKey: string;
  url: string;
  description: string;
  enabled: boolean;
  eventTypes: string[];
  secret: string;
  previousSecret?: string;
  previousSecretExpiresAt?: Date;
  pinnedIp?: string;
  autoDisabledAt?: Date;
  consecutiveFailures: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Public view of a destination; secret is only sent once on create/rotate. */
export interface WebhookDestinationPublic {
  id: string;
  sellerPublicKey: string;
  url: string;
  description: string;
  enabled: boolean;
  eventTypes: string[];
  pinnedIp?: string;
  autoDisabledAt?: Date;
  consecutiveFailures: number;
  createdAt: Date;
  updatedAt: Date;
  hasSecret: true;
  secret?: string;
  previousSecretExpiresAt?: Date;
}

export function toPublicDestination(
  destination: WebhookDestination,
  options: { includeSecret?: boolean } = {},
): WebhookDestinationPublic {
  const view: WebhookDestinationPublic = {
    id: destination.id,
    sellerPublicKey: destination.sellerPublicKey,
    url: destination.url,
    description: destination.description,
    enabled: destination.enabled,
    eventTypes: [...destination.eventTypes],
    pinnedIp: destination.pinnedIp,
    autoDisabledAt: destination.autoDisabledAt,
    consecutiveFailures: destination.consecutiveFailures,
    createdAt: destination.createdAt,
    updatedAt: destination.updatedAt,
    hasSecret: true,
    previousSecretExpiresAt: destination.previousSecretExpiresAt,
  };
  if (options.includeSecret) {
    view.secret = destination.secret;
  }
  return view;
}

export function isWebhookEventType(value: unknown): value is WebhookEventType {
  return (
    typeof value === 'string' &&
    (WEBHOOK_EVENT_TYPES as readonly string[]).includes(value)
  );
}
