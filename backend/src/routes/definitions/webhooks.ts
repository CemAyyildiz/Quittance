/**
 * Route definitions for seller-owned webhook administration.
 */
import { z } from 'zod';
import { defineRoute } from '../define-route';
import { WEBHOOK_EVENT_TYPES } from '../../services/webhook-types';
import { errors, success } from './schemas';

const TAGS = ['Webhooks'];
const sellerSession = {
  Authorization: {
    description: 'Bearer <seller session token> from POST /api/auth/token.',
    required: true,
  },
};
const deliveryIdParams = z.object({ id: z.string().uuid() });
const destinationIdParams = z.object({ id: z.string().uuid() });
const Delivery = z.object({
  id: z.string(),
  eventId: z.string(),
  type: z.string(),
  version: z.number().int(),
  status: z.enum(['pending', 'leased', 'delivered', 'dead_letter']),
  attempts: z.number().int(),
  invoiceId: z.string().nullable(),
  destinationId: z.string().nullable(),
  sellerPublicKey: z.string(),
  createdAt: z.string(),
  nextAttemptAt: z.string(),
  leaseExpiresAt: z.string().nullable(),
  lastError: z.string().nullable(),
  deliveredAt: z.string().nullable(),
  deadLetteredAt: z.string().nullable(),
}).meta({ id: 'WebhookDelivery' });
const Destination = z.object({
  id: z.string(),
  sellerPublicKey: z.string(),
  url: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  eventTypes: z.array(z.string()),
  pinnedIp: z.string().optional(),
  autoDisabledAt: z.string().optional(),
  consecutiveFailures: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  hasSecret: z.literal(true),
  secret: z.string().optional(),
  previousSecretExpiresAt: z.string().optional(),
}).meta({ id: 'WebhookDestination' });
const DestinationInput = z.object({
  url: z.string(),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  eventTypes: z.array(z.enum(WEBHOOK_EVENT_TYPES)).optional(),
});
const UpdateDestinationInput = DestinationInput.partial().extend({
  rotateSecret: z.boolean().optional(),
  overlapSeconds: z.number().int().min(0).max(86_400).optional(),
});
function adminErrors(...statuses: number[]) {
  const responses = errors(...statuses);
  if (responses[429]) {
    responses[429] = {
      ...responses[429],
      headers: {
        'Retry-After': 'Seconds until the seller may retry.',
        'X-RateLimit-Limit': 'Maximum requests in the current window.',
        'X-RateLimit-Remaining': 'Requests remaining in the current window.',
        'X-RateLimit-Reset': 'Unix timestamp when the current window resets.',
      },
    };
  }
  return responses;
}

export const listWebhookDeliveries = defineRoute({
  method: 'get',
  path: '/api/webhooks/deliveries',
  operationId: 'listWebhookDeliveries',
  summary: 'List webhook deliveries for the signed-in seller',
  tags: TAGS,
  headers: sellerSession,
  query: z.object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    status: z.enum(['pending', 'leased', 'delivered', 'dead_letter']).optional(),
    invoiceId: z.string().optional(),
    destinationId: z.string().uuid().optional(),
  }),
  responses: {
    200: { description: 'Seller-owned delivery records.', schema: success(z.array(Delivery)) },
    ...adminErrors(400, 401, 429, 500, 503),
  },
});

export const replayWebhookDelivery = defineRoute({
  method: 'post',
  path: '/api/webhooks/deliveries/:id/replay',
  operationId: 'replayWebhookDelivery',
  summary: 'Replay a completed webhook delivery owned by the signed-in seller',
  tags: TAGS,
  headers: sellerSession,
  params: deliveryIdParams,
  responses: {
    200: { description: 'The delivery is queued again.', schema: success(Delivery) },
    ...adminErrors(401, 404, 409, 429, 500, 503),
  },
});

export const createWebhookDestination = defineRoute({
  method: 'post',
  path: '/api/webhooks/destinations',
  operationId: 'createWebhookDestination',
  summary: 'Create a webhook destination for the signed-in seller',
  tags: TAGS,
  headers: sellerSession,
  body: DestinationInput,
  responses: {
    201: { description: 'Destination and its secret. Save the secret now.', schema: success(Destination) },
    ...adminErrors(400, 401, 409, 429, 500, 503),
  },
});

export const listWebhookDestinations = defineRoute({
  method: 'get',
  path: '/api/webhooks/destinations',
  operationId: 'listWebhookDestinations',
  summary: 'List webhook destinations for the signed-in seller',
  tags: TAGS,
  headers: sellerSession,
  responses: {
    200: { description: 'Seller-owned destinations; secrets are not returned.', schema: success(z.array(Destination)) },
    ...adminErrors(401, 429, 500, 503),
  },
});

export const updateWebhookDestination = defineRoute({
  method: 'patch',
  path: '/api/webhooks/destinations/:id',
  operationId: 'updateWebhookDestination',
  summary: 'Update a webhook destination owned by the signed-in seller',
  tags: TAGS,
  headers: sellerSession,
  params: destinationIdParams,
  body: UpdateDestinationInput,
  responses: {
    200: { description: 'Updated destination.', schema: success(Destination) },
    ...adminErrors(400, 401, 404, 429, 500, 503),
  },
});

export const rotateWebhookDestinationSecret = defineRoute({
  method: 'post',
  path: '/api/webhooks/destinations/:id/rotate-secret',
  operationId: 'rotateWebhookDestinationSecret',
  summary: 'Rotate a destination secret owned by the signed-in seller',
  tags: TAGS,
  headers: sellerSession,
  params: destinationIdParams,
  body: z.object({ overlapSeconds: z.number().int().min(0).max(86_400).optional() }),
  responses: {
    200: { description: 'Updated destination and its new secret.', schema: success(Destination) },
    ...adminErrors(400, 401, 404, 429, 500, 503),
  },
});

export const deleteWebhookDestination = defineRoute({
  method: 'delete',
  path: '/api/webhooks/destinations/:id',
  operationId: 'deleteWebhookDestination',
  summary: 'Delete a webhook destination owned by the signed-in seller',
  tags: TAGS,
  headers: sellerSession,
  params: destinationIdParams,
  responses: {
    200: { description: 'Destination deleted.', schema: success(z.object({ deleted: z.literal(true) })) },
    ...adminErrors(401, 404, 429, 500, 503),
  },
});

export const testWebhookDestination = defineRoute({
  method: 'post',
  path: '/api/webhooks/destinations/:id/test',
  operationId: 'testWebhookDestination',
  summary: 'Send a signed test event to a destination owned by the signed-in seller',
  tags: TAGS,
  headers: sellerSession,
  params: destinationIdParams,
  responses: {
    200: {
      description: 'Test delivery result.',
      schema: success(z.object({
        delivered: z.boolean(),
        statusCode: z.number().int().optional(),
        error: z.string().optional(),
        eventId: z.string(),
      })),
    },
    ...adminErrors(400, 401, 404, 429, 500, 503),
  },
});
