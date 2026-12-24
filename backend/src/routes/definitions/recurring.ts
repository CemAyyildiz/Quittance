/**
 * Route definitions for /api/recurring/*. Handlers live in src/server-mvp.ts.
 */
import { z } from 'zod';
import { defineRoute } from '../define-route';
import { EXAMPLE_SELLER, errors, success } from './schemas';

const TAGS = ['Recurring'];

const SubscriptionCharge = z
  .object({
    invoiceId: z.string(),
    period: z.number().int(),
    amount: z.number(),
    assetCode: z.string(),
    payerPublicKey: z.string(),
    txHash: z.string(),
    ledger: z.number().int(),
    chargedAt: z.string().optional(),
    proof: z.string(),
  })
  .meta({ id: 'RecurringCharge' });

const SubscriptionSummary = z
  .object({
    subscriptionId: z.string(),
    sellerPublicKey: z.string(),
    chargeCount: z.number().int(),
    totalCharged: z.number(),
    charges: z.array(SubscriptionCharge),
  })
  .meta({ id: 'RecurringSubscription' });

export const listRecurringSubscriptions = defineRoute({
  method: 'get',
  path: '/api/recurring/subscriptions',
  operationId: 'listRecurringSubscriptions',
  summary: "List a seller's recurring subscriptions and their indexed charges",
  tags: TAGS,
  query: z.object({
    sellerPublicKey: z.string().optional().meta({ description: 'Seller whose subscriptions are listed.', example: EXAMPLE_SELLER }),
  }),
  responses: {
    200: { description: 'Subscriptions with their charges.', schema: success(z.array(SubscriptionSummary)) },
    ...errors(400, 500),
  },
});

export const syncRecurringCharges = defineRoute({
  method: 'post',
  path: '/api/recurring/sync',
  operationId: 'syncRecurringCharges',
  summary: 'Index recurring charge events from Soroban RPC (operator only)',
  description:
    'Requires `Authorization: Bearer <RECURRING_SYNC_TOKEN>`. Events are read only from the configured RECURRING_CONTRACT_ID.',
  tags: TAGS,
  headers: {
    Authorization: { description: 'Bearer RECURRING_SYNC_TOKEN.', required: true },
  },
  body: z.object({
    startLedger: z.unknown().optional().meta({ description: 'First ledger to read (positive integer).', example: 1000 }),
    limit: z.unknown().optional().meta({ description: 'Events per page, 1 to 200 (default 100).', example: 100 }),
  }),
  responses: {
    200: {
      description: 'Counts of indexed, skipped and fetched events.',
      schema: success(z.object({ created: z.number().int(), skipped: z.number().int(), fetched: z.number().int() })),
    },
    ...errors(400, 401, 500, 503),
  },
});
