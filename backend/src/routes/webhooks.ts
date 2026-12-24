// Webhook delivery and destination endpoints (issues #1257/#1258).
//
// Seller identity comes only from the authenticated seller session.
import { Router, type Request, type Response } from 'express';
import logger, { errorFields } from '../utils/log';
import { getStorage } from '../storage/storage-factory';
import type { InvoiceStore } from '../storage/storage-factory';
import { registerMountedRoute } from './define-route';
import * as defs from './definitions/webhooks';
import { sellerSessionRateLimit } from '../middleware/rate-limit-stub';
import type {
  WebhookDestinationPublic,
  WebhookOutboxRow,
} from '../services/webhook-types';
import {
  WebhookDestinationError,
  createDestination,
  deleteDestination,
  listDestinations,
  testDestination,
  updateDestination,
} from '../services/webhook-destinations.service';
import type { WebhookUrlGuardOptions } from '../services/webhook-url-guard';

const router = Router();
const MOUNT = '/api/webhooks';
const adminRateLimit = sellerSessionRateLimit('webhook-admin', { maxRequests: 60 });

function requireSeller(req: Request, res: Response): string | null {
  if (!req.sellerAccount) {
    res.status(401).set('WWW-Authenticate', 'Bearer').json({
      success: false,
      code: 'SESSION_REQUIRED',
      error: 'An authenticated seller session is required.',
    });
    return null;
  }
  return req.sellerAccount;
}

function guardOptionsForRequest(req: Request): WebhookUrlGuardOptions {
  const host = req.get('host');
  const selfUrls = host ? [`${req.protocol}://${host}`, `https://${host}`, `http://${host}`] : [];
  return { selfUrls };
}

function serializeDelivery(row: WebhookOutboxRow) {
  return {
    id: row.id,
    eventId: row.eventId,
    type: row.type,
    version: row.version,
    status: row.status,
    attempts: row.attempts,
    invoiceId: row.invoiceId ?? null,
    destinationId: row.destinationId ?? null,
    sellerPublicKey: row.sellerPublicKey,
    createdAt: row.createdAt.toISOString(),
    nextAttemptAt: row.nextAttemptAt.toISOString(),
    leaseExpiresAt: row.leaseExpiresAt?.toISOString() ?? null,
    lastError: row.lastError ?? null,
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    deadLetteredAt: row.deadLetteredAt?.toISOString() ?? null,
  };
}

function serializeDestination(destination: WebhookDestinationPublic) {
  return {
    ...destination,
    createdAt: destination.createdAt.toISOString(),
    updatedAt: destination.updatedAt.toISOString(),
    autoDisabledAt: destination.autoDisabledAt?.toISOString(),
    previousSecretExpiresAt: destination.previousSecretExpiresAt?.toISOString(),
  };
}

function requireDeliveryStore(storage: InvoiceStore) {
  if (
    !storage.listWebhookDeliveries ||
    !storage.getWebhookDeliveryById ||
    !storage.replayWebhookDelivery
  ) {
    throw new Error('Webhook deliveries are not supported by this storage backend');
  }
  return storage as InvoiceStore &
    Required<
      Pick<
        InvoiceStore,
        'listWebhookDeliveries' | 'getWebhookDeliveryById' | 'replayWebhookDelivery'
      >
    >;
}

function handleError(res: Response, error: unknown, context: string): void {
  if (error instanceof WebhookDestinationError) {
    res.status(error.status).json({
      success: false,
      code: error.code,
      error: error.message,
    });
    return;
  }
  logger.error(context, errorFields(error));
  res.status(500).json({
    success: false,
    error: error instanceof Error ? error.message : 'Unexpected webhook error',
  });
}

// ── Deliveries ──────────────────────────────────────────────────────────

registerMountedRoute(router, MOUNT, defs.listWebhookDeliveries, adminRateLimit, async (req: Request, res: Response) => {
  const seller = requireSeller(req, res);
  if (!seller) return;
  try {
    const storage = requireDeliveryStore(await getStorage());
    const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : 50;
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(Math.floor(limitRaw), 1), 200)
      : 50;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const invoiceId = typeof req.query.invoiceId === 'string' ? req.query.invoiceId : undefined;
    const destinationId =
      typeof req.query.destinationId === 'string' ? req.query.destinationId : undefined;
    const rows = await storage.listWebhookDeliveries(seller, {
      status,
      invoiceId,
      destinationId,
      limit,
    });
    res.json({ success: true, data: rows.map(serializeDelivery) });
  } catch (error) {
    handleError(res, error, 'List webhook deliveries failed');
  }
});

registerMountedRoute(router, MOUNT, defs.replayWebhookDelivery, adminRateLimit, async (req: Request, res: Response) => {
  const seller = requireSeller(req, res);
  if (!seller) return;
  try {
    const storage = requireDeliveryStore(await getStorage());
    const existing = await storage.getWebhookDeliveryById(req.params.id);
    if (!existing || existing.sellerPublicKey !== seller) {
      res.status(404).json({
        success: false,
        code: 'DELIVERY_NOT_FOUND',
        error: 'Webhook delivery not found.',
      });
      return;
    }
    if (existing.status === 'pending' || existing.status === 'leased') {
      res.status(409).json({
        success: false,
        code: 'DELIVERY_IN_PROGRESS',
        error: 'This delivery is already queued or in flight.',
      });
      return;
    }
    const replayed = await storage.replayWebhookDelivery(req.params.id, seller);
    if (!replayed) {
      res.status(409).json({
        success: false,
        code: 'DELIVERY_NOT_REPLAYABLE',
        error: 'This delivery cannot be replayed.',
      });
      return;
    }
    res.json({ success: true, data: serializeDelivery(replayed) });
  } catch (error) {
    handleError(res, error, 'Replay webhook delivery failed');
  }
});

// ── Destinations ────────────────────────────────────────────────────────

registerMountedRoute(router, MOUNT, defs.createWebhookDestination, adminRateLimit, async (req: Request, res: Response) => {
  const seller = requireSeller(req, res);
  if (!seller) return;
  try {
    const destination = await createDestination(seller, req.body ?? {}, guardOptionsForRequest(req));
    res.status(201).json({ success: true, data: serializeDestination(destination) });
  } catch (error) {
    handleError(res, error, 'Create webhook destination failed');
  }
});

registerMountedRoute(router, MOUNT, defs.listWebhookDestinations, adminRateLimit, async (req: Request, res: Response) => {
  const seller = requireSeller(req, res);
  if (!seller) return;
  try {
    const destinations = await listDestinations(seller);
    res.json({ success: true, data: destinations.map(serializeDestination) });
  } catch (error) {
    handleError(res, error, 'List webhook destinations failed');
  }
});

registerMountedRoute(router, MOUNT, defs.updateWebhookDestination, adminRateLimit, async (req: Request, res: Response) => {
  const seller = requireSeller(req, res);
  if (!seller) return;
  try {
    const updated = await updateDestination(
      seller,
      req.params.id,
      req.body ?? {},
      guardOptionsForRequest(req),
    );
    if (!updated) {
      res.status(404).json({
        success: false,
        code: 'DESTINATION_NOT_FOUND',
        error: 'Webhook destination not found.',
      });
      return;
    }
    res.json({ success: true, data: serializeDestination(updated) });
  } catch (error) {
    handleError(res, error, 'Update webhook destination failed');
  }
});

registerMountedRoute(router, MOUNT, defs.rotateWebhookDestinationSecret, adminRateLimit, async (req: Request, res: Response) => {
  const seller = requireSeller(req, res);
  if (!seller) return;
  try {
    const updated = await updateDestination(
      seller,
      req.params.id,
      { rotateSecret: true, overlapSeconds: req.body?.overlapSeconds },
      guardOptionsForRequest(req),
    );
    if (!updated) {
      res.status(404).json({
        success: false,
        code: 'DESTINATION_NOT_FOUND',
        error: 'Webhook destination not found.',
      });
      return;
    }
    res.json({ success: true, data: serializeDestination(updated) });
  } catch (error) {
    handleError(res, error, 'Rotate webhook secret failed');
  }
});

registerMountedRoute(router, MOUNT, defs.deleteWebhookDestination, adminRateLimit, async (req: Request, res: Response) => {
  const seller = requireSeller(req, res);
  if (!seller) return;
  try {
    const deleted = await deleteDestination(seller, req.params.id);
    if (!deleted) {
      res.status(404).json({
        success: false,
        code: 'DESTINATION_NOT_FOUND',
        error: 'Webhook destination not found.',
      });
      return;
    }
    res.json({ success: true, data: { deleted: true } });
  } catch (error) {
    handleError(res, error, 'Delete webhook destination failed');
  }
});

registerMountedRoute(router, MOUNT, defs.testWebhookDestination, adminRateLimit, async (req: Request, res: Response) => {
  const seller = requireSeller(req, res);
  if (!seller) return;
  try {
    const result = await testDestination(seller, req.params.id);
    if (!result) {
      res.status(404).json({
        success: false,
        code: 'DESTINATION_NOT_FOUND',
        error: 'Webhook destination not found.',
      });
      return;
    }
    res.json({ success: true, data: result });
  } catch (error) {
    handleError(res, error, 'Test webhook destination failed');
  }
});

export default router;
