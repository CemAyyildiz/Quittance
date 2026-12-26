import { z } from 'zod';
import { defineRoute } from '../define-route';
import { errors, success } from './schemas';

const TAGS = ['Unmatched payments'];
const sellerSession = { Authorization: { description: 'Bearer <seller session token> from POST /api/auth/token.', required: true } };
const idParams = z.object({ id: z.string().uuid() });
const Entry = z.object({
  id: z.string().uuid(), sellerPublicKey: z.string(), txHash: z.string(), ledger: z.number().int(), payerPublicKey: z.string(),
  assetCode: z.string(), assetIssuer: z.string().optional(), amount: z.string(), memo: z.string().optional(), invoiceId: z.string().uuid().optional(),
  reason: z.enum(['overpaid', 'wrong-asset', 'late', 'invoice-closed', 'unknown-memo']),
  status: z.enum(['open', 'refunded', 'dismissed', 'applied']), resolutionNote: z.string().optional(), refundTxHash: z.string().optional(),
  createdAt: z.string().datetime(), resolvedAt: z.string().datetime().optional(),
});

export const listUnmatchedPayments = defineRoute({
  method: 'get', path: '/api/unmatched-payments', operationId: 'listUnmatchedPayments', summary: "List the session seller's unmatched payments", tags: TAGS, headers: sellerSession,
  query: z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).default(0), invoiceId: z.string().uuid().optional() }),
  responses: { 200: { description: 'Seller-scoped unmatched payments with offset pagination.', schema: success(z.object({ items: z.array(Entry), total: z.number().int(), openCount: z.number().int(), limit: z.number().int(), offset: z.number().int(), nextOffset: z.number().int().optional() })) }, ...errors(400, 401, 503) },
});

export const resolveUnmatchedPayment = defineRoute({
  method: 'post', path: '/api/unmatched-payments/:id/resolve', operationId: 'resolveUnmatchedPayment', summary: 'Dismiss or verify a refund for an unmatched payment', tags: TAGS, headers: sellerSession, params: idParams,
  body: z.object({ action: z.enum(['refund', 'dismiss']), refundTxHash: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(), note: z.string().trim().max(500).optional() }),
  responses: { 200: { description: 'Resolved entry.', schema: success(Entry) }, ...errors(400, 401, 404, 409, 503) },
});

export const applyUnmatchedPayment = defineRoute({
  method: 'post', path: '/api/unmatched-payments/:id/apply', operationId: 'applyUnmatchedPayment', summary: 'Apply a recorded late payment to its expired invoice', tags: TAGS, headers: sellerSession, params: idParams,
  responses: { 200: { description: 'Invoice settled with the recorded payment.', schema: success(z.object({ unmatchedPayment: Entry, invoice: z.unknown() })) }, ...errors(400, 401, 404, 409, 503) },
});
