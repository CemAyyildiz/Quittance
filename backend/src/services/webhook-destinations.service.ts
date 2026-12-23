// Per-seller webhook destination management (issue #1258).
import { randomBytes, randomUUID } from 'crypto';
import logger, { errorFields } from '../utils/log';
import { getStorage } from '../storage/storage-factory';
import type { InvoiceStore } from '../storage/storage-factory';
import {
  buildWebhookTestPayload,
} from './webhook-payloads';
import {
  WEBHOOK_ATTEMPT_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_SIGNATURE_V1_HEADER,
  WEBHOOK_SIGNATURE_VERSION,
  WEBHOOK_SIGNATURE_VERSION_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  activeDestinationSecrets,
  buildLegacyWebhookSignatureHeader,
  buildWebhookSignatureHeader,
} from './webhook.service';
import { sendWebhookRequest } from './webhook-transport';
import {
  WEBHOOK_EVENT_TYPES,
  toPublicDestination,
  type WebhookDestination,
  type WebhookDestinationPublic,
} from './webhook-types';
import {
  validateWebhookUrl,
  type WebhookUrlGuardOptions,
} from './webhook-url-guard';

export class WebhookDestinationError extends Error {
  status: number;
  code: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function maxDestinationsPerSeller(): number {
  const raw = Number(process.env.WEBHOOK_MAX_DESTINATIONS_PER_SELLER);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 10;
}

function defaultSecretOverlapSeconds(): number {
  const raw = Number(process.env.WEBHOOK_SECRET_OVERLAP_SECONDS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 24 * 60 * 60;
}

function timeoutMs(): number {
  const raw = Number(process.env.WEBHOOK_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 5_000;
}

function failureThreshold(): number {
  const raw = Number(process.env.WEBHOOK_AUTO_DISABLE_FAILURES);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 5;
}

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString('hex')}`;
}

function requireDestinationStore(storage: InvoiceStore): InvoiceStore &
  Required<
    Pick<
      InvoiceStore,
      | 'createWebhookDestination'
      | 'getWebhookDestinationById'
      | 'listWebhookDestinations'
      | 'updateWebhookDestination'
      | 'deleteWebhookDestination'
    >
  > {
  if (
    !storage.createWebhookDestination ||
    !storage.getWebhookDestinationById ||
    !storage.listWebhookDestinations ||
    !storage.updateWebhookDestination ||
    !storage.deleteWebhookDestination
  ) {
    throw new Error('Webhook destinations are not supported by this storage backend');
  }
  return storage as any;
}

function validateEventTypes(eventTypes: unknown): string[] {
  if (eventTypes === undefined) return [...WEBHOOK_EVENT_TYPES];
  if (!Array.isArray(eventTypes) || eventTypes.some((type) => typeof type !== 'string')) {
    throw new WebhookDestinationError(
      'INVALID_EVENT_TYPES',
      'eventTypes must be an array of invoice event types.',
    );
  }
  const allowed = new Set<string>(WEBHOOK_EVENT_TYPES);
  const unique = [...new Set(eventTypes as string[])];
  const invalid = unique.filter((type) => !allowed.has(type));
  if (invalid.length > 0) {
    throw new WebhookDestinationError(
      'INVALID_EVENT_TYPES',
      `Unsupported event type(s): ${invalid.join(', ')}`,
    );
  }
  return unique;
}

async function validateDestinationUrl(
  url: unknown,
  guardOptions: WebhookUrlGuardOptions = {},
): Promise<{ url: string; pinnedIp: string }> {
  if (typeof url !== 'string') {
    throw new WebhookDestinationError('INVALID_URL', 'Webhook URL is required.');
  }
  const result = await validateWebhookUrl(url, guardOptions);
  if (!result.ok) {
    throw new WebhookDestinationError(
      'INVALID_WEBHOOK_URL',
      result.error,
      400,
    );
  }
  return { url: result.url, pinnedIp: result.pinnedIp };
}

export async function listDestinations(
  sellerPublicKey: string,
): Promise<WebhookDestinationPublic[]> {
  const storage = requireDestinationStore(await getStorage());
  const destinations = await storage.listWebhookDestinations(sellerPublicKey);
  return destinations.map((destination) => toPublicDestination(destination));
}

export async function getDestination(
  sellerPublicKey: string,
  id: string,
): Promise<WebhookDestinationPublic | undefined> {
  const storage = requireDestinationStore(await getStorage());
  const destination = await storage.getWebhookDestinationById(id);
  if (!destination || destination.sellerPublicKey !== sellerPublicKey) return undefined;
  return toPublicDestination(destination);
}

export async function createDestination(
  sellerPublicKey: string,
  input: {
    url: string;
    description?: string;
    enabled?: boolean;
    eventTypes?: unknown;
  },
  guardOptions: WebhookUrlGuardOptions = {},
): Promise<WebhookDestinationPublic> {
  const storage = requireDestinationStore(await getStorage());
  const existing = await storage.listWebhookDestinations(sellerPublicKey);
  if (existing.length >= maxDestinationsPerSeller()) {
    throw new WebhookDestinationError(
      'WEBHOOK_DESTINATION_LIMIT_REACHED',
      `A seller may have at most ${maxDestinationsPerSeller()} webhook destinations.`,
      409,
    );
  }

  const eventTypes = validateEventTypes(input.eventTypes);
  const { url, pinnedIp } = await validateDestinationUrl(input.url, guardOptions);
  if (input.description !== undefined && typeof input.description !== 'string') {
    throw new WebhookDestinationError('INVALID_DESCRIPTION', 'description must be a string.');
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new WebhookDestinationError('INVALID_ENABLED', 'enabled must be a boolean.');
  }

  const now = new Date();
  const destination: WebhookDestination = {
    id: randomUUID(),
    sellerPublicKey,
    url,
    description: input.description ?? '',
    enabled: input.enabled ?? true,
    eventTypes,
    secret: generateWebhookSecret(),
    pinnedIp,
    consecutiveFailures: 0,
    createdAt: now,
    updatedAt: now,
  };
  const created = await storage.createWebhookDestination(destination);
  return toPublicDestination(created, { includeSecret: true });
}

export async function updateDestination(
  sellerPublicKey: string,
  id: string,
  updates: {
    url?: string;
    description?: string;
    enabled?: boolean;
    eventTypes?: unknown;
    rotateSecret?: boolean;
    overlapSeconds?: number;
  },
  guardOptions: WebhookUrlGuardOptions = {},
): Promise<WebhookDestinationPublic | undefined> {
  const storage = requireDestinationStore(await getStorage());
  const existing = await storage.getWebhookDestinationById(id);
  if (!existing || existing.sellerPublicKey !== sellerPublicKey) return undefined;

  const changes: Partial<WebhookDestination> = {};
  let rotated = false;

  if (updates.url !== undefined) {
    if (typeof updates.url !== 'string' || updates.url === existing.url) {
      // Re-validate even if unchanged so a previously accepted URL cannot be
      // retained after a stricter guard update.
      if (typeof updates.url !== 'string') {
        throw new WebhookDestinationError('INVALID_URL', 'Webhook URL must be a string.');
      }
    }
    const validated = await validateDestinationUrl(updates.url, guardOptions);
    changes.url = validated.url;
    changes.pinnedIp = validated.pinnedIp;
  }
  if (updates.description !== undefined) {
    if (typeof updates.description !== 'string') {
      throw new WebhookDestinationError('INVALID_DESCRIPTION', 'description must be a string.');
    }
    changes.description = updates.description;
  }
  if (updates.eventTypes !== undefined) {
    changes.eventTypes = validateEventTypes(updates.eventTypes);
  }
  if (updates.enabled !== undefined) {
    if (typeof updates.enabled !== 'boolean') {
      throw new WebhookDestinationError('INVALID_ENABLED', 'enabled must be a boolean.');
    }
    changes.enabled = updates.enabled;
    if (updates.enabled) {
      // Explicit re-enable clears the auto-disable marker and failure count.
      changes.autoDisabledAt = undefined;
      changes.consecutiveFailures = 0;
    }
  }
  if (updates.rotateSecret) {
    if (
      updates.overlapSeconds !== undefined &&
      (typeof updates.overlapSeconds !== 'number' ||
        !Number.isFinite(updates.overlapSeconds) ||
        updates.overlapSeconds < 0)
    ) {
      throw new WebhookDestinationError(
        'INVALID_OVERLAP',
        'overlapSeconds must be a non-negative number.',
      );
    }
    const overlapSeconds = updates.overlapSeconds ?? defaultSecretOverlapSeconds();
    changes.previousSecret = existing.secret;
    changes.previousSecretExpiresAt = new Date(Date.now() + overlapSeconds * 1000);
    changes.secret = generateWebhookSecret();
    rotated = true;
  }

  const updated = await storage.updateWebhookDestination(id, sellerPublicKey, changes);
  if (!updated) return undefined;
  return toPublicDestination(updated, { includeSecret: rotated });
}

export async function deleteDestination(
  sellerPublicKey: string,
  id: string,
): Promise<boolean> {
  const storage = requireDestinationStore(await getStorage());
  return storage.deleteWebhookDestination(id, sellerPublicKey);
}

export async function testDestination(
  sellerPublicKey: string,
  id: string,
): Promise<
  | {
      delivered: boolean;
      statusCode?: number;
      error?: string;
      eventId: string;
    }
  | undefined
> {
  const storage = requireDestinationStore(await getStorage());
  const destination = await storage.getWebhookDestinationById(id);
  if (!destination || destination.sellerPublicKey !== sellerPublicKey) return undefined;
  if (!destination.enabled) {
    throw new WebhookDestinationError(
      'DESTINATION_DISABLED',
      'This webhook destination is disabled. Re-enable it before testing.',
      400,
    );
  }

  const eventId = randomUUID();
  const now = new Date();
  const payload = JSON.stringify(buildWebhookTestPayload(eventId, now));
  const timestamp = Math.floor(now.getTime() / 1000).toString();
  const secrets = activeDestinationSecrets(destination, now);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    [WEBHOOK_SIGNATURE_HEADER.toLowerCase()]: buildLegacyWebhookSignatureHeader(payload, secrets),
    [WEBHOOK_SIGNATURE_V1_HEADER.toLowerCase()]: buildWebhookSignatureHeader(
      payload,
      secrets,
      timestamp,
    ),
    [WEBHOOK_SIGNATURE_VERSION_HEADER.toLowerCase()]: WEBHOOK_SIGNATURE_VERSION,
    [WEBHOOK_EVENT_HEADER.toLowerCase()]: 'webhook.test',
    [WEBHOOK_EVENT_ID_HEADER.toLowerCase()]: eventId,
    [WEBHOOK_ATTEMPT_HEADER.toLowerCase()]: '1',
    [WEBHOOK_TIMESTAMP_HEADER.toLowerCase()]: timestamp,
  };

  let response: { ok: boolean; statusCode?: number; error?: string };
  try {
    response = await sendWebhookRequest({
      url: destination.url,
      pinnedIp: destination.pinnedIp,
      headers,
      body: payload,
      timeoutMs: timeoutMs(),
    });
  } catch (error) {
    response = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  if (response.ok) {
    if (destination.consecutiveFailures > 0) {
      await storage.updateWebhookDestination(id, sellerPublicKey, { consecutiveFailures: 0 });
    }
    logger.info('Webhook test delivered', { destinationId: id, eventId });
  } else {
    const failures = (destination.consecutiveFailures ?? 0) + 1;
    const changes: Partial<WebhookDestination> = { consecutiveFailures: failures };
    if (failures >= failureThreshold()) {
      changes.enabled = false;
      changes.autoDisabledAt = new Date();
    }
    await storage.updateWebhookDestination(id, sellerPublicKey, changes);
    logger.warn('Webhook test failed', {
      destinationId: id,
      eventId,
      statusCode: response.statusCode,
      ...errorFields(response.error ?? 'delivery_failed'),
    });
  }

  return {
    delivered: response.ok,
    statusCode: response.statusCode,
    error: response.error,
    eventId,
  };
}
