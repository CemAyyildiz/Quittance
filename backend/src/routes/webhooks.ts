// Webhook delivery and destination endpoints (issues #1257/#1258).
//
// Seller identity follows the existing MVP convention: sellerPublicKey is
// supplied in the query string, body, or X-Seller-Public-Key header and must
// match the owning seller of every delivery or destination.
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import logger, { errorFields } from '../utils/log';
import { stellarPublicKeySchema } from '../utils/validation';
import { getStorage } from '../storage/storage-factory';
import type { InvoiceStore } from '../storage/storage-factory';
import type { WebhookOutboxRow } from '../services/webhook-types';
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

function sellerCandidate(req: Request): unknown {
  return (
    req.query.sellerPublicKey ??
    (req.body && typeof req.body === 'object' ? req.body.sellerPublicKey : undefined) ??
    req.get('x-seller-public-key')
  );
}

function requireSeller(req: Request, res: Response): string | null {
  const parsed = stellarPublicKeySchema.safeParse(sellerCandidate(req));
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      code: 'SELLER_REQUIRED',
      error: 'A valid sellerPublicKey is required.',
    });
    return null;
  }
  return parsed.data;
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

router.get('/deliveries', async (req: Request, res: Response) => {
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

router.post('/deliveries/:id/replay', async (req: Request, res: Response) => {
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

const createDestinationSchema = z.object({
  url: z.string(),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  eventTypes: z.array(z.string()).optional(),
});

router.post('/destinations', async (req: Request, res: Response) => {
  const seller = requireSeller(req, res);
  if (!seller) return;
  const parsed = createDestinationSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      code: 'INVALID_DESTINATION',
      error: 'Invalid webhook destination payload.',
    });
    return;
  }
  try {
    const destination = await createDestination(seller, parsed.data, guardOptionsForRequest(req));
    res.status(201).json({ success: true, data: destination });
  } catch (error) {
    handleError(res, error, 'Create webhook destination failed');
  }
});

router.get('/destinations', async (req: Request, res: Response) => {
  const seller = requireSeller(req, res);
  if (!seller) return;
  try {
    const destinations = await listDestinations(seller);
    res.json({ success: true, data: destinations });
  } catch (error) {
    handleError(res, error, 'List webhook destinations failed');
  }
});

const updateDestinationSchema = z.object({
  url: z.string().optional(),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  eventTypes: z.array(z.string()).optional(),
  rotateSecret: z.boolean().optional(),
  overlapSeconds: z.number().optional(),
});

router.patch('/destinations/:id', async (req: Request, res: Response) => {
  const seller = requireSeller(req, res);
  if (!seller) return;
  const parsed = updateDestinationSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      code: 'INVALID_DESTINATION',
      error: 'Invalid webhook destination payload.',
    });
    return;
  }
  try {
    const updated = await updateDestination(
      seller,
      req.params.id,
      parsed.data,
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
    res.json({ success: true, data: updated });
  } catch (error) {
    handleError(res, error, 'Update webhook destination failed');
  }
});

const rotateSchema = z.object({
  overlapSeconds: z.number().optional(),
});

router.post('/destinations/:id/rotate-secret', async (req: Request, res: Response) => {
  const seller = requireSeller(req, res);
  if (!seller) return;
  const parsed = rotateSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      code: 'INVALID_OVERLAP',
      error: 'Invalid secret rotation payload.',
    });
    return;
  }
  try {
    const updated = await updateDestination(
      seller,
      req.params.id,
      { rotateSecret: true, overlapSeconds: parsed.data.overlapSeconds },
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
    res.json({ success: true, data: updated });
  } catch (error) {
    handleError(res, error, 'Rotate webhook secret failed');
  }
});

router.delete('/destinations/:id', async (req: Request, res: Response) => {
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

router.post('/destinations/:id/test', async (req: Request, res: Response) => {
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
