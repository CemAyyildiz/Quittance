/**
 * Route definitions for /api/invoices/*. Handlers live in src/server-mvp.ts.
 *
 * Field order inside each input schema follows the order the handler used to
 * check those fields, because the first failing field decides the response.
 * `inputErrors` keep the legacy `code`/`error` (and status) for failures the
 * handler used to report itself.
 */
import { z } from 'zod';
import { memoByteLengthSchema, stellarPublicKeySchema } from '../../utils/validation';
import { VerifyErrorCode, VerifyErrorMessages } from '../../utils/verify-errors';
import { AnchorErrorCode } from '../../utils/canonical-proof';
import { defineRoute, type InputErrorRule } from '../define-route';
import {
  AnchorDigest,
  BatchCreateResult,
  CreateInvoiceRequest,
  CreateInvoiceResult,
  DuplicateInvoiceResult,
  EXAMPLE_INVOICE_ID,
  EXAMPLE_PAYER,
  EXAMPLE_SELLER,
  EXAMPLE_TX_HASH,
  ImportResult,
  Invoice,
  InvoiceBackupRecord,
  InvoiceStats,
  Pagination,
  PaymentInfo,
  StatusHistoryEntry,
  errors,
  invoiceIdParams,
  sellerKeyParam,
  success,
} from './schemas';

const TAGS = ['Invoices'];

const sellerQueryRequired = (code = 'SELLER_PUBLIC_KEY_REQUIRED'): InputErrorRule => ({
  in: 'query',
  field: 'sellerPublicKey',
  code,
  error: 'sellerPublicKey query parameter is required',
});

const notOwningSeller = (location: 'query' | 'body'): InputErrorRule => ({
  in: location,
  field: 'sellerPublicKey',
  code: 'NOT_OWNING_SELLER',
  error: 'Not the owning seller',
  status: 403,
});

const sellerRequiredBody: InputErrorRule = {
  in: 'body',
  field: 'sellerPublicKey',
  code: 'SELLER_REQUIRED',
  error: 'sellerPublicKey is required',
};

// ---------------------------------------------------------------------------
// Examples (main flows)
// ---------------------------------------------------------------------------

const exampleInvoice = {
  id: EXAMPLE_INVOICE_ID,
  network: 'TESTNET',
  sellerPublicKey: EXAMPLE_SELLER,
  amount: 25,
  lineItems: [{ label: 'Logo design', quantity: 1, unitPrice: 25 }],
  assetCode: 'XLM',
  memo: 'QT-7F3K9P2M',
  description: 'Logo design',
  customerName: 'Ada',
  status: 'PENDING',
  createdAt: '2026-01-05T10:00:00.000Z',
  expiresAt: '2026-01-12T10:00:00.000Z',
  originalExpiresAt: '2026-01-12T10:00:00.000Z',
  expiryExtended: false,
  payments: [],
  receivedAmount: '0',
  remainingAmount: '25',
};

const examplePaidInvoice = {
  ...exampleInvoice,
  status: 'PAID',
  paymentTxHash: EXAMPLE_TX_HASH,
  payerPublicKey: EXAMPLE_PAYER,
  ledger: 512345,
  paidAt: '2026-01-05T10:04:00.000Z',
  payments: [
    { txHash: EXAMPLE_TX_HASH, amount: '25.0000000', payerPublicKey: EXAMPLE_PAYER, ledger: 512345, paidAt: '2026-01-05T10:04:00.000Z' },
  ],
  receivedAmount: '25.0000000',
  remainingAmount: '0',
};

// ---------------------------------------------------------------------------
// Backup (import/export)
// ---------------------------------------------------------------------------

const backupDate = z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid date');

/** One row of the JSON array accepted by POST /api/invoices/import. */
export const backupInvoice = z.object({
  id: z.string().min(1),
  sellerPublicKey: stellarPublicKeySchema,
  sellerName: z.string().optional(),
  sellerMuxedAddress: z.string().optional(),
  amount: z.number().positive().finite(),
  lineItems: z.array(z.object({
    label: z.string(),
    quantity: z.number(),
    unitPrice: z.number(),
  })).optional(),
  assetCode: z.string().min(1),
  assetIssuer: z.string().optional(),
  memo: memoByteLengthSchema.min(1),
  description: z.string().optional(),
  customerName: z.string().optional(),
  customerEmail: z.string().optional(),
  status: z.enum(['PENDING', 'PAID', 'REFUNDED', 'EXPIRED', 'CANCELLED', 'UNCOLLECTIBLE']),
  paymentTxHash: z.string().min(1).optional(),
  payerPublicKey: z.string().optional(),
  ledger: z.number().int().positive().optional(),
  refundTxHash: z.string().min(1).optional(),
  refundedAt: backupDate.optional(),
  refundLedger: z.number().int().positive().optional(),
  anchoringTxHash: z.string().min(1).optional(),
  payments: z.array(z.object({
    txHash: z.string().min(1),
    amount: z.string(),
    payerPublicKey: z.string(),
    ledger: z.number().int().positive(),
    paidAt: backupDate,
  })).optional(),
  receivedAmount: z.string().optional(),
  createdAt: backupDate,
  paidAt: backupDate.optional(),
  expiresAt: backupDate,
  originalExpiresAt: backupDate.optional(),
  expiryExtended: z.boolean().optional(),
}).refine((invoice) => invoice.status !== 'PAID' || !!invoice.paymentTxHash, {
  message: 'Paid invoices require a paymentTxHash',
}).meta({ id: 'InvoiceBackupImportRow' });

const invalidBackup = (location: 'query' | 'body'): InputErrorRule => ({
  in: location,
  code: 'INVALID_BACKUP',
  error: 'Invalid invoice backup or sellerPublicKey',
});

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

export const createInvoice = defineRoute({
  method: 'post',
  path: '/api/invoices',
  operationId: 'createInvoice',
  summary: 'Create an invoice',
  description:
    'Creates a pending invoice with a unique memo. With an Idempotency-Key header, a repeated submit by the same seller returns the original invoice (and sets Idempotent-Replayed: true).',
  tags: TAGS,
  headers: {
    'Idempotency-Key': { description: 'Optional client key that makes a double submit safe.' },
  },
  body: CreateInvoiceRequest,
  bodyExample: {
    amount: 25,
    assetCode: 'XLM',
    description: 'Logo design',
    customerName: 'Ada',
    sellerPublicKey: EXAMPLE_SELLER,
    expiresInDays: 7,
  },
  responses: {
    201: {
      description: 'Invoice created (or replayed).',
      schema: success(CreateInvoiceResult),
      headers: { 'Idempotent-Replayed': 'true when an Idempotency-Key replay returned an existing invoice.' },
      example: {
        success: true,
        data: {
          invoice: exampleInvoice,
          paymentUrl: `http://localhost:3000/pay/${EXAMPLE_INVOICE_ID}`,
          qrCode: 'data:image/png;base64,...',
          stellarQrCode: 'data:image/png;base64,...',
          stellarPaymentUri: `web+stellar:pay?destination=${EXAMPLE_SELLER}&amount=25&memo=QT-7F3K9P2M&memo_type=MEMO_TEXT`,
        },
      },
    },
    ...errors(400, 409, 429),
    503: { description: 'No unique memo could be generated (MEMO_GENERATION_FAILED); retry.', schema: errors(503)[503].schema },
  },
});

export const createInvoiceBatch = defineRoute({
  method: 'post',
  path: '/api/invoices/batch',
  operationId: 'createInvoiceBatch',
  summary: 'Create a batch of invoices atomically (all rows or none)',
  description:
    'Every row is validated like POST /api/invoices and must belong to the top-level sellerPublicKey (a row may omit it and inherit, or use a muxed address of the same base account). Any invalid row rejects the whole batch with per-row field errors in `rowErrors` and creates nothing. Counts as a weighted cost (one unit per row) against the seller-create limiter; with an Idempotency-Key header, a repeated submit of the same batch returns the original invoices. The body schema here is deliberately loose: row validation is the handler\'s, so failures keep the per-row error shape.',
  tags: TAGS,
  headers: {
    'Idempotency-Key': { description: 'Optional client key that makes a double submit safe.' },
  },
  body: z.looseObject({
    sellerPublicKey: z
      .string()
      .optional()
      .meta({ description: 'Stellar public key (G... or muxed M...) of the seller every row belongs to.', example: EXAMPLE_SELLER }),
    invoices: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .meta({ description: 'Invoice inputs, each shaped like the POST /api/invoices body; sellerPublicKey may be omitted per row.' }),
  }),
  responses: {
    201: {
      description: 'Batch created (or replayed), invoices in input order.',
      schema: success(BatchCreateResult),
      headers: { 'Idempotent-Replayed': 'true when an Idempotency-Key replay returned the original batch.' },
    },
    ...errors(400, 409, 429, 501, 503),
  },
});

export const importInvoices = defineRoute({
  method: 'post',
  path: '/api/invoices/import',
  operationId: 'importInvoices',
  summary: 'Import a JSON invoice backup',
  description: 'All rows and conflicts are validated before any row is written. Existing ids are skipped.',
  tags: TAGS,
  query: z.object({ sellerPublicKey: stellarPublicKeySchema }),
  body: z.array(backupInvoice),
  inputErrors: [invalidBackup('query'), invalidBackup('body')],
  responses: {
    200: { description: 'Import summary.', schema: success(ImportResult) },
    ...errors(400),
  },
});

export const getInvoiceStats = defineRoute({
  method: 'get',
  path: '/api/invoices/stats',
  operationId: 'getInvoiceStats',
  summary: 'Invoice statistics for a seller',
  tags: TAGS,
  query: z.object({ sellerPublicKey: sellerKeyParam }),
  inputErrors: [sellerQueryRequired()],
  responses: {
    200: { description: 'One stats row (array kept for backwards compatibility).', schema: success(z.array(InvoiceStats)) },
    ...errors(400, 500),
  },
});

export const exportInvoices = defineRoute({
  method: 'get',
  path: '/api/invoices/export',
  operationId: 'exportInvoices',
  summary: 'Download a JSON backup of the seller\'s invoices',
  tags: TAGS,
  query: z.object({
    sellerPublicKey: stellarPublicKeySchema,
    includeCustomerEmail: z.enum(['true', 'false']).optional(),
  }),
  inputErrors: [
    { ...sellerQueryRequired(), when: 'missing' },
    { in: 'query', field: 'sellerPublicKey', code: 'INVALID_SELLER_PUBLIC_KEY', error: 'Invalid sellerPublicKey' },
    { in: 'query', field: 'includeCustomerEmail', code: 'INVALID_INCLUDE_CUSTOMER_EMAIL', error: 'includeCustomerEmail must be true or false' },
  ],
  responses: {
    200: {
      description: 'JSON array attachment (Content-Disposition: attachment; filename="quittance-invoices.json").',
      schema: z.array(InvoiceBackupRecord),
      headers: { 'Content-Disposition': 'attachment; filename="quittance-invoices.json"' },
    },
    ...errors(400, 500),
  },
});

const csvExportBase = {
  method: 'get' as const,
  summary: 'Download invoices as CSV',
  tags: TAGS,
  query: z.object({
    sellerPublicKey: sellerKeyParam,
    status: z
      .string()
      .regex(/^(paid|all)?$/i)
      .optional()
      .meta({ description: '"paid" (default) or "all", case-insensitive.' }),
  }),
  inputErrors: [
    { ...sellerQueryRequired() },
    { in: 'query' as const, field: 'status', code: 'INVALID_EXPORT_STATUS', error: 'status must be "paid" or "all"' },
  ],
  responses: {
    200: {
      description: 'UTF-8 CSV with BOM, as an attachment.',
      contentType: 'text/csv',
      schema: z.string(),
      headers: { 'Content-Disposition': 'attachment; filename="quittance-paid-invoices.csv" (or quittance-invoices.csv for status=all)' },
    },
    ...errors(400, 500),
  },
};

export const lookupInvoices = defineRoute({
  method: 'post',
  path: '/api/invoices/lookup',
  operationId: 'lookupInvoices',
  summary: "Map transaction hashes to the seller's own invoices",
  description:
    'Hashes that are malformed, unknown or belong to another seller are left out of the result. At most 100 hashes per request.',
  tags: TAGS,
  body: z.object({
    sellerPublicKey: z.string().meta({ description: 'Seller whose invoices are searched.', example: EXAMPLE_SELLER }),
    txHashes: z.array(z.string()).meta({ description: 'Transaction hashes (64 hex characters).', example: [EXAMPLE_TX_HASH] }),
  }),
  responses: {
    200: {
      description: 'Matching invoices keyed by transaction hash.',
      schema: success(z.record(z.string(), z.object({ invoiceId: z.string(), invoiceNumber: z.string() }))),
    },
    ...errors(400, 500),
  },
});

export const exportInvoicesCsv = defineRoute({
  ...csvExportBase,
  path: '/api/invoices/export.csv',
  operationId: 'exportInvoicesCsv',
});

export const exportInvoicesCsvAlias = defineRoute({
  ...csvExportBase,
  path: '/api/invoices/csv',
  operationId: 'exportInvoicesCsvAlias',
  summary: 'Download invoices as CSV (alias of /api/invoices/export.csv)',
});

export const getInvoice = defineRoute({
  method: 'get',
  path: '/api/invoices/:id',
  operationId: 'getInvoice',
  summary: 'Get an invoice',
  description:
    'Public (the pay page uses it). Owner-only fields (customerEmail, sellerEmail) are included only when sellerPublicKey matches the invoice seller.',
  tags: TAGS,
  params: invoiceIdParams,
  query: z.object({ sellerPublicKey: z.string().optional().meta({ description: 'Pass the seller key to receive owner-only fields.' }) }),
  responses: {
    200: { description: 'The invoice.', schema: success(Invoice), example: { success: true, data: exampleInvoice } },
    ...errors(404, 500),
  },
});

export const listInvoices = defineRoute({
  method: 'get',
  path: '/api/invoices',
  operationId: 'listInvoices',
  summary: 'List a seller\'s invoices (cursor pagination)',
  tags: TAGS,
  query: z.object({
    sellerPublicKey: sellerKeyParam,
    status: z
      .string()
      .regex(/^(pending|paid|expired|cancelled)$/i)
      .optional()
      .meta({ description: 'PENDING, PAID, EXPIRED or CANCELLED (case-insensitive).' }),
    assetCode: z.string().trim().min(1).optional(),
    createdFrom: z
      .union([z.iso.date(), z.iso.datetime({ offset: true })])
      .optional()
      .meta({ description: 'YYYY-MM-DD (start of day, UTC) or an ISO date-time with Z or an offset.' }),
    createdTo: z
      .union([z.iso.date(), z.iso.datetime({ offset: true })])
      .optional()
      .meta({ description: 'YYYY-MM-DD (end of day, UTC) or an ISO date-time with Z or an offset.' }),
    cursor: z.string().optional(),
    search: z.string().optional().meta({ description: 'At least 2 characters after trimming.' }),
    limit: z.string().optional().meta({ description: 'Integer 1-100 (default 50; larger values are clamped, invalid values use the default).' }),
    offset: z.string().optional().meta({ description: 'Ignored by cursor pagination; accepted for compatibility.' }),
  }),
  inputErrors: [
    sellerQueryRequired(),
    { in: 'query', field: 'status', code: 'INVALID_STATUS_FILTER', error: 'status must be PENDING, PAID, EXPIRED, or CANCELLED' },
    { in: 'query', field: 'assetCode', code: 'INVALID_ASSET_CODE', error: 'assetCode must be a non-empty string' },
    { in: 'query', field: 'createdFrom', code: 'INVALID_DATE_FILTER', error: 'Date filters must be valid date strings' },
    { in: 'query', field: 'createdTo', code: 'INVALID_DATE_FILTER', error: 'Date filters must be valid date strings' },
    { in: 'query', field: 'cursor', code: 'INVALID_CURSOR', error: 'cursor must be a single string value' },
    { in: 'query', field: 'search', code: 'INVALID_SEARCH', error: 'search must be a single string value' },
  ],
  responses: {
    200: {
      description: 'One page of invoices (owner view).',
      schema: success(z.array(Invoice), { pagination: Pagination }),
    },
    ...errors(400, 500),
  },
});

export const getInvoiceHistory = defineRoute({
  method: 'get',
  path: '/api/invoices/:id/history',
  operationId: 'getInvoiceHistory',
  summary: 'Append-only status history (owning seller only)',
  tags: TAGS,
  params: invoiceIdParams,
  query: z.object({ sellerPublicKey: sellerKeyParam }),
  inputErrors: [sellerQueryRequired()],
  responses: {
    200: { description: 'History rows, oldest first.', schema: success(z.array(StatusHistoryEntry)) },
    ...errors(400, 403, 404, 500),
  },
});

export const recordPartialPayment = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/partial-payment',
  operationId: 'recordPartialPayment',
  summary: 'Record a confirmed partial payment (owning seller only)',
  tags: TAGS,
  params: invoiceIdParams,
  body: z.object({
    sellerPublicKey: sellerKeyParam,
    txHash: z.string().meta({ description: '64-character hex transaction hash.', example: EXAMPLE_TX_HASH }),
  }),
  inputErrors: [
    notOwningSeller('body'),
    {
      in: 'body', field: 'txHash', when: 'missing',
      code: VerifyErrorCode.TX_HASH_REQUIRED, error: VerifyErrorMessages[VerifyErrorCode.TX_HASH_REQUIRED],
    },
    {
      in: 'body', field: 'txHash',
      code: VerifyErrorCode.INVALID_TX_HASH, error: VerifyErrorMessages[VerifyErrorCode.INVALID_TX_HASH],
    },
  ],
  responses: {
    200: { description: 'Updated invoice.', schema: success(Invoice) },
    ...errors(400, 403, 404),
  },
});

export const getProofDigest = defineRoute({
  method: 'get',
  path: '/api/invoices/:id/proof-digest',
  operationId: 'getProofDigest',
  summary: 'Canonical digest the seller anchors on chain (paid invoices, owner only)',
  tags: ['Anchoring'],
  params: invoiceIdParams,
  query: z.object({ sellerPublicKey: sellerKeyParam }),
  inputErrors: [notOwningSeller('query')],
  responses: {
    200: { description: 'Digest and contract id (null when anchoring is not configured).', schema: success(AnchorDigest) },
    ...errors(400, 403, 404, 500),
  },
});

const digestMismatch: InputErrorRule = {
  in: 'body', field: 'digest', code: AnchorErrorCode.DIGEST_MISMATCH, error: 'Digest does not match the invoice',
};

export const prepareAnchor = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/anchor/prepare',
  operationId: 'prepareAnchor',
  summary: 'Check a digest before the wallet signs the anchor transaction',
  tags: ['Anchoring'],
  params: invoiceIdParams,
  body: z.object({
    sellerPublicKey: sellerKeyParam,
    digest: z.string().meta({ description: 'Hex SHA-256 digest from proof-digest.' }),
    scheme: z.string().optional().meta({ description: 'Receipt digest scheme; must be quittance-receipt-v1 when present.' }),
  }),
  inputErrors: [notOwningSeller('body'), digestMismatch],
  responses: {
    200: { description: 'Digest accepted.', schema: success(AnchorDigest) },
    ...errors(400, 403, 404, 409, 500),
  },
});

export const anchorInvoice = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/anchor',
  operationId: 'anchorInvoice',
  summary: 'Record a confirmed on-chain anchor transaction',
  tags: ['Anchoring'],
  params: invoiceIdParams,
  body: z.object({
    sellerPublicKey: sellerKeyParam,
    txHash: z.string().regex(/^[0-9a-fA-F]{64}$/),
    digest: z.string(),
    scheme: z.string().optional().meta({ description: 'Receipt digest scheme; must be quittance-receipt-v1 when present.' }),
  }),
  inputErrors: [
    notOwningSeller('body'),
    { in: 'body', field: 'txHash', code: AnchorErrorCode.INVALID_TX_HASH, error: 'Invalid anchoring transaction hash' },
    digestMismatch,
  ],
  responses: {
    200: { description: 'Anchored invoice.', schema: success(Invoice) },
    ...errors(400, 403, 404, 409, 500),
  },
});

export const getPaymentInfo = defineRoute({
  method: 'get',
  path: '/api/invoices/:id/payment-info',
  operationId: 'getPaymentInfo',
  summary: 'Payment link, QR codes and SEP-7 URI for an invoice (public)',
  tags: TAGS,
  params: invoiceIdParams,
  responses: {
    200: { description: 'Payment info.', schema: success(PaymentInfo) },
    ...errors(404, 500),
  },
});

export const duplicateInvoice = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/duplicate',
  operationId: 'duplicateInvoice',
  summary: 'Duplicate an invoice as a new pending invoice (owner only)',
  tags: TAGS,
  params: invoiceIdParams,
  body: z.object({
    sellerPublicKey: sellerKeyParam,
    copyCustomerEmail: z.boolean().optional(),
  }),
  inputErrors: [
    sellerRequiredBody,
    { in: 'body', field: 'copyCustomerEmail', code: 'INVALID_COPY_CUSTOMER_EMAIL', error: 'copyCustomerEmail must be a boolean' },
  ],
  responses: {
    201: { description: 'The new invoice.', schema: success(DuplicateInvoiceResult) },
    ...errors(400, 403, 404),
  },
});

const sellerOnlyBody = z.object({ sellerPublicKey: sellerKeyParam });

export const cancelInvoice = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/cancel',
  operationId: 'cancelInvoice',
  summary: 'Void a pending invoice (owner only; idempotent)',
  tags: TAGS,
  params: invoiceIdParams,
  body: sellerOnlyBody,
  inputErrors: [sellerRequiredBody],
  responses: {
    200: { description: 'Cancelled invoice.', schema: success(Invoice) },
    ...errors(400, 403, 404),
  },
});

export const markUncollectible = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/uncollectible',
  operationId: 'markUncollectible',
  summary: 'Mark an invoice uncollectible (owner only; idempotent)',
  description: 'A missing seller key is reported as 404 so the endpoint does not reveal which ids exist.',
  tags: TAGS,
  params: invoiceIdParams,
  body: sellerOnlyBody,
  inputErrors: [{ in: 'body', field: 'sellerPublicKey', code: 'INVOICE_NOT_FOUND', error: 'Invoice not found', status: 404 }],
  responses: {
    200: { description: 'Updated invoice.', schema: success(Invoice) },
    ...errors(400, 403, 404),
  },
});

export const sendInvoice = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/send',
  operationId: 'sendInvoice',
  summary: 'Queue an invoice email to its customer (owner only)',
  description:
    'Queues the email in the outbox and answers 202 without waiting on SMTP. Repeating the request returns the same message unless `resend` is true.',
  tags: TAGS,
  params: invoiceIdParams,
  responses: {
    202: {
      description: 'Queued.',
      schema: z.object({
        success: z.literal(true),
        data: z.object({
          messageId: z.string(),
          template: z.string(),
          status: z.string(),
          duplicate: z.boolean(),
        }),
      }),
    },
    ...errors(400, 404, 409, 429, 500, 503),
  },
});

export const extendInvoiceExpiry = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/extend-expiry',
  operationId: 'extendInvoiceExpiry',
  summary: 'Extend an unpaid invoice\'s expiry once (owner only)',
  tags: TAGS,
  params: invoiceIdParams,
  body: z.object({
    sellerPublicKey: sellerKeyParam,
    expiresAt: z.string().min(1).meta({ format: 'date-time', description: 'New expiry; must be later than the current one.' }),
  }),
  inputErrors: [
    sellerRequiredBody,
    { in: 'body', field: 'expiresAt', when: 'missing', code: 'INVALID_EXPIRY', error: 'expiresAt is required' },
    { in: 'body', field: 'expiresAt', code: 'INVALID_EXPIRY', error: 'expiresAt must be an ISO date-time string' },
  ],
  responses: {
    200: { description: 'Updated invoice.', schema: success(Invoice) },
    ...errors(400, 403, 404),
  },
});

export const verifyPayment = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/verify',
  operationId: 'verifyPayment',
  summary: 'Verify a Stellar payment for an invoice',
  description:
    'Checks the transaction on Horizon (success, memo, destination, amount, asset, time bounds, self-payment) and records it. A payment below the remaining amount is recorded as partial.',
  tags: TAGS,
  params: invoiceIdParams,
  body: z.object({
    txHash: z.string().meta({ description: '64-character hex transaction hash.', example: EXAMPLE_TX_HASH }),
    network: z.string().optional().meta({ description: 'TESTNET or PUBLIC as reported by the wallet.' }),
    networkPassphrase: z.string().optional(),
    payerName: z.string().optional(),
    payerEmail: z.string().optional(),
  }),
  bodyExample: { txHash: EXAMPLE_TX_HASH, network: 'TESTNET' },
  inputErrors: [
    {
      in: 'body', field: 'txHash', when: 'missing',
      code: VerifyErrorCode.TX_HASH_REQUIRED, error: VerifyErrorMessages[VerifyErrorCode.TX_HASH_REQUIRED],
    },
    {
      in: 'body', field: 'txHash',
      code: VerifyErrorCode.INVALID_TX_HASH, error: VerifyErrorMessages[VerifyErrorCode.INVALID_TX_HASH],
    },
  ],
  responses: {
    200: {
      description: 'Payment recorded.',
      schema: success(Invoice, { message: z.string() }),
      example: { success: true, data: examplePaidInvoice, message: 'Payment verified on Stellar' },
    },
    400: {
      description: 'The transaction does not settle this invoice; `code` says why.',
      schema: errors(400)[400].schema,
      example: {
        success: false,
        code: VerifyErrorCode.MEMO_MISMATCH,
        error: VerifyErrorMessages[VerifyErrorCode.MEMO_MISMATCH],
        requestId: 'V1StGXR8_Z5jdHi6B-myT',
      },
    },
    ...errors(404, 429, 500),
  },
});

export const refundInvoice = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/refund',
  operationId: 'refundInvoice',
  summary: 'Record an on-chain refund of a paid invoice (owner only)',
  tags: TAGS,
  params: invoiceIdParams,
  body: z.object({ sellerPublicKey: sellerKeyParam, refundTxHash: z.string().min(1) }),
  inputErrors: [
    { in: 'body', code: 'REFUND_FIELDS_REQUIRED', error: 'sellerPublicKey and refundTxHash are required' },
  ],
  responses: {
    200: { description: 'Refunded invoice.', schema: success(Invoice, { message: z.string() }) },
    ...errors(400, 403, 404, 500),
  },
});

export const simulatePayment = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/simulate-payment',
  operationId: 'simulatePayment',
  summary: 'Mark an invoice paid without a transaction (ALLOW_SIMULATE=true only)',
  description: 'Responds 404 unless the server runs with ALLOW_SIMULATE=true.',
  tags: ['Development'],
  params: invoiceIdParams,
  responses: {
    200: { description: 'Simulated payment.', schema: success(Invoice, { message: z.string() }) },
    ...errors(400, 404, 500),
  },
});
