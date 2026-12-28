/**
 * Route definitions for /api/payer/* (receipts of the paying wallet). Handlers
 * live in src/routes/payer-receipts.ts; the token comes from
 * POST /api/auth/payer-token.
 */
import { z } from 'zod';
import { defineRoute } from '../define-route';
import { Invoice, errors, invoiceIdParams, success } from './schemas';

const TAGS = ['Payer receipts'];

const PAYER_BEARER = {
  Authorization: { description: 'Bearer <payer token> from POST /api/auth/payer-token.', required: true },
};

export const PayerReceipt = Invoice.extend({
  payerContribution: z.string().meta({ description: 'Sum this account paid towards the invoice, as a decimal string.' }),
}).meta({ id: 'PayerReceipt', description: 'Public invoice fields with only the payments made by the session account.' });

const OffsetPagination = z
  .object({ limit: z.number().int(), offset: z.number().int(), total: z.number().int() })
  .meta({ id: 'OffsetPagination' });

export const listPayerReceipts = defineRoute({
  method: 'get',
  path: '/api/payer/receipts',
  operationId: 'listPayerReceipts',
  summary: 'List the invoices the session account paid, newest first',
  tags: TAGS,
  headers: PAYER_BEARER,
  query: z.object({
    limit: z.string().optional().meta({ description: 'Page size (default 50, at most 100).' }),
    offset: z.string().optional().meta({ description: 'Rows to skip.' }),
  }),
  responses: {
    200: { description: 'One page of receipts.', schema: success(z.array(PayerReceipt), { pagination: OffsetPagination }) },
    ...errors(401, 500, 503),
  },
});

export const getPayerReceipt = defineRoute({
  method: 'get',
  path: '/api/payer/receipts/:id',
  operationId: 'getPayerReceipt',
  summary: 'Get one receipt of the session account',
  description: 'Returns 404 unless the session account paid part of the invoice.',
  tags: TAGS,
  headers: PAYER_BEARER,
  params: invoiceIdParams,
  responses: {
    200: { description: 'The receipt.', schema: success(PayerReceipt) },
    ...errors(401, 404, 500, 503),
  },
});
