/**
 * Route definitions for /api/invoices/*. Handlers live in src/app.ts.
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
  BatchAnchorPlan,
  BatchAnchorProof,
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
  isoDateTime,
  success,
} from './schemas';

const TAGS = ['Invoices'];

/**
 * Seller routes take the seller from the session token issued by
 * POST /api/auth/token; 401 without a valid session, 503 when sign-in is not
 * configured on the server.
 */
const sellerSession = {
  Authorization: { description: 'Bearer <seller session token> from POST /api/auth/token.', required: true },
  'X-Acting-For': {
    description: 'Optional seller account (G...) that delegated a role to the session account; the call then acts for that seller.',
  },
};
/** 403 when X-Acting-For names a seller without a delegation, or a role too low for the route. */
const sessionErrors = () => errors(401, 403, 503);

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
  status: z.enum(['PENDING', 'PAID', 'CLAIMABLE', 'REFUNDED', 'EXPIRED', 'CANCELLED', 'UNCOLLECTIBLE']),
  paymentTxHash: z.string().min(1).optional(),
  claimableBalanceId: z.string().optional(),
  claimTxHash: z.string().optional(),
  claimableReclaimAt: backupDate.optional(),
  claimableReclaimedAt: backupDate.optional(),
  payerPublicKey: z.string().optional(),
  ledger: z.number().int().positive().optional(),
  refundTxHash: z.string().min(1).optional(),
  refundedAt: backupDate.optional(),
  refundLedger: z.number().int().positive().optional(),
  refunds: z.array(z.object({
    txHash: z.string().min(1),
    paymentTxHash: z.string().min(1),
    amount: z.string(),
    ledger: z.number().int().positive(),
    refundedAt: backupDate,
  })).optional(),
  refundedAmount: z.string().optional(),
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

const invalidBackup: InputErrorRule = {
  in: 'body',
  code: 'INVALID_BACKUP',
  error: 'Invalid invoice backup',
};

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

export const createInvoice = defineRoute({
  method: 'post',
  path: '/api/invoices',
  operationId: 'createInvoice',
  summary: 'Create an invoice',
  description:
    'Creates a pending invoice with a unique memo for the session seller; sellerPublicKey must be that account or a muxed address of it (403 SELLER_MISMATCH otherwise). With an Idempotency-Key header, a repeated submit by the same seller returns the original invoice (and sets Idempotent-Replayed: true).',
  tags: TAGS,
  headers: {
    ...sellerSession,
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
    ...errors(400, 401, 403, 409, 429),
    503: {
      description: 'No unique memo could be generated (MEMO_GENERATION_FAILED; retry), or seller sign-in is not configured (AUTH_UNAVAILABLE).',
      schema: errors(503)[503].schema,
    },
  },
});

export const createInvoiceBatch = defineRoute({
  method: 'post',
  path: '/api/invoices/batch',
  operationId: 'createInvoiceBatch',
  summary: 'Create a batch of invoices atomically (all rows or none)',
  description:
    'Requires a seller session. Every row is validated like POST /api/invoices and must belong to the session seller account (a row may omit sellerPublicKey and inherit the session account, or use a muxed address of it; a top-level sellerPublicKey, when sent, must also be that account). Any invalid row rejects the whole batch with per-row field errors in `rowErrors` and creates nothing. Counts as a weighted cost (one unit per row) against the seller-create limiter; with an Idempotency-Key header, a repeated submit of the same batch returns the original invoices, and the same key with a different (even partially overlapping) batch is a conflict. An oversize body is rejected with a detailed 413 before parsing. The body schema here is deliberately loose: row validation is the handler\'s, so failures keep the per-row error shape.',
  tags: TAGS,
  headers: {
    ...sellerSession,
    'Idempotency-Key': { description: 'Optional client key that makes a double submit safe.' },
  },
  body: z.looseObject({
    sellerPublicKey: z
      .string()
      .optional()
      .meta({ description: 'Optional; when present it must be the session seller account (or a muxed address of it). The session, not this field, identifies the seller.', example: EXAMPLE_SELLER }),
    invoices: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .meta({ description: 'Invoice inputs, each shaped like the POST /api/invoices body; sellerPublicKey may be omitted per row and then inherits the session account.' }),
  }),
  responses: {
    201: {
      description: 'Batch created (or replayed), invoices in input order.',
      schema: success(BatchCreateResult),
      headers: { 'Idempotent-Replayed': 'true when an Idempotency-Key replay returned the original batch.' },
    },
    ...errors(400, 401, 403, 409, 413, 429, 501, 503),
  },
});

export const sponsorFee = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/sponsor-fee',
  operationId: 'sponsorInvoiceFee',
  summary: 'Wrap the payer-signed invoice payment in a sponsor-paid fee bump',
  description:
    'Available only when the deployment configures a fee sponsor; otherwise 404. ' +
    'The inner transaction must be exactly one payment of the remaining invoice amount ' +
    'to the invoice destination, with the invoice memo, signed by the payer and valid for at most five minutes. ' +
    'The response is not submitted; the payer submits it.',
  tags: TAGS,
  params: invoiceIdParams,
  body: z.object({
    innerTransactionXdr: z.string().min(1).max(20_000),
    payerAddress: stellarPublicKeySchema,
  }).strict(),
  responses: {
    200: {
      description: 'Signed fee-bump envelope.',
      schema: success(z.object({ signedXdr: z.string(), hash: z.string() })),
    },
    ...errors(400, 404, 409, 429, 503),
  },
});

export const importInvoices = defineRoute({
  method: 'post',
  path: '/api/invoices/import',
  operationId: 'importInvoices',
  summary: 'Import a JSON invoice backup',
  description: 'All rows and conflicts are validated before any row is written. Existing ids are skipped. Every row must belong to the session seller.',
  tags: TAGS,
  headers: sellerSession,
  body: z.array(backupInvoice),
  inputErrors: [invalidBackup],
  responses: {
    200: { description: 'Import summary.', schema: success(ImportResult) },
    ...errors(400, 403, 500),
    ...sessionErrors(),
  },
});

export const getInvoiceStats = defineRoute({
  method: 'get',
  path: '/api/invoices/stats',
  operationId: 'getInvoiceStats',
  summary: 'Invoice statistics for the session seller',
  tags: TAGS,
  headers: sellerSession,
  responses: {
    200: { description: 'One stats row (array kept for backwards compatibility).', schema: success(z.array(InvoiceStats)) },
    ...errors(400, 500),
    ...sessionErrors(),
  },
});

export const exportInvoices = defineRoute({
  method: 'get',
  path: '/api/invoices/export',
  operationId: 'exportInvoices',
  summary: 'Download a JSON backup of the session seller\'s invoices',
  tags: TAGS,
  headers: sellerSession,
  query: z.object({
    includeCustomerEmail: z.enum(['true', 'false']).optional(),
  }),
  inputErrors: [
    { in: 'query', field: 'includeCustomerEmail', code: 'INVALID_INCLUDE_CUSTOMER_EMAIL', error: 'includeCustomerEmail must be true or false' },
  ],
  responses: {
    200: {
      description: 'JSON array attachment (Content-Disposition: attachment; filename="quittance-invoices.json").',
      schema: z.array(InvoiceBackupRecord),
      headers: { 'Content-Disposition': 'attachment; filename="quittance-invoices.json"' },
    },
    ...errors(400, 500),
    ...sessionErrors(),
  },
});

const csvExportBase = {
  method: 'get' as const,
  summary: 'Download the session seller\'s invoices as CSV',
  tags: TAGS,
  headers: sellerSession,
  query: z.object({
    status: z
      .string()
      .regex(/^(paid|all)?$/i)
      .optional()
      .meta({ description: '"paid" (default) or "all", case-insensitive.' }),
  }),
  inputErrors: [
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
    ...sessionErrors(),
  },
};

export const lookupInvoices = defineRoute({
  method: 'post',
  path: '/api/invoices/lookup',
  operationId: 'lookupInvoices',
  summary: "Map transaction hashes to the session seller's own invoices",
  description:
    'Hashes that are malformed, unknown or belong to another seller are left out of the result. At most 100 hashes per request.',
  tags: TAGS,
  headers: sellerSession,
  body: z.object({
    txHashes: z.array(z.string()).meta({ description: 'Transaction hashes (64 hex characters).', example: [EXAMPLE_TX_HASH] }),
  }),
  responses: {
    200: {
      description: 'Matching invoices keyed by transaction hash.',
      schema: success(z.record(z.string(), z.object({ invoiceId: z.string(), invoiceNumber: z.string() }))),
    },
    ...errors(400, 500),
    ...sessionErrors(),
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
    'Public (the pay page uses it). Owner-only fields (customerEmail, sellerEmail, email delivery) are included only for the owning seller\'s session; a missing or invalid token gets the public view.',
  tags: TAGS,
  headers: {
    Authorization: { description: 'Optional Bearer <seller session token>; the owner receives owner-only fields.' },
  },
  params: invoiceIdParams,
  responses: {
    200: { description: 'The invoice.', schema: success(Invoice), example: { success: true, data: exampleInvoice } },
    ...errors(404, 429, 500, 503),
  },
});

export const listInvoices = defineRoute({
  method: 'get',
  path: '/api/invoices',
  operationId: 'listInvoices',
  summary: 'List the session seller\'s invoices (cursor pagination)',
  tags: TAGS,
  headers: sellerSession,
  query: z.object({
    status: z
      .string()
      .regex(/^(pending|paid|refunded|partially_refunded|expired|cancelled|uncollectible)$/i)
      .optional()
      .meta({ description: 'PENDING, PAID, REFUNDED, PARTIALLY_REFUNDED, EXPIRED, CANCELLED or UNCOLLECTIBLE (case-insensitive).' }),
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
    { in: 'query', field: 'status', code: 'INVALID_STATUS_FILTER', error: 'status must be PENDING, PAID, REFUNDED, PARTIALLY_REFUNDED, EXPIRED, CANCELLED, or UNCOLLECTIBLE' },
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
    ...sessionErrors(),
  },
});

export const getInvoiceHistory = defineRoute({
  method: 'get',
  path: '/api/invoices/:id/history',
  operationId: 'getInvoiceHistory',
  summary: 'Append-only status history (owning seller only)',
  tags: TAGS,
  headers: sellerSession,
  params: invoiceIdParams,
  responses: {
    200: { description: 'History rows, oldest first.', schema: success(z.array(StatusHistoryEntry)) },
    ...errors(400, 404, 500),
    ...sessionErrors(),
  },
});

export const recordPartialPayment = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/partial-payment',
  operationId: 'recordPartialPayment',
  summary: 'Record a confirmed partial payment (owning seller only)',
  tags: TAGS,
  headers: sellerSession,
  params: invoiceIdParams,
  body: z.object({
    txHash: z.string().meta({ description: '64-character hex transaction hash.', example: EXAMPLE_TX_HASH }),
  }),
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
    200: { description: 'Updated invoice.', schema: success(Invoice) },
    ...errors(400, 404, 500),
    ...sessionErrors(),
  },
});

export const getProofDigest = defineRoute({
  method: 'get',
  path: '/api/invoices/:id/proof-digest',
  operationId: 'getProofDigest',
  summary: 'Canonical digest the seller anchors on chain (paid invoices, owner only)',
  tags: ['Anchoring'],
  headers: sellerSession,
  params: invoiceIdParams,
  responses: {
    200: { description: 'Digest and contract id (null when anchoring is not configured).', schema: success(AnchorDigest) },
    ...errors(400, 404, 500),
    ...sessionErrors(),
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
  headers: sellerSession,
  params: invoiceIdParams,
  body: z.object({
    digest: z.string().meta({ description: 'Hex SHA-256 digest from proof-digest.' }),
    scheme: z.string().optional().meta({ description: 'Receipt digest scheme; must be quittance-receipt-v1 when present.' }),
  }),
  inputErrors: [digestMismatch],
  responses: {
    200: { description: 'Digest accepted.', schema: success(AnchorDigest) },
    ...errors(400, 404, 409, 500),
    ...sessionErrors(),
  },
});

export const anchorInvoice = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/anchor',
  operationId: 'anchorInvoice',
  summary: 'Record a confirmed on-chain anchor transaction',
  tags: ['Anchoring'],
  headers: sellerSession,
  params: invoiceIdParams,
  body: z.object({
    txHash: z.string().regex(/^[0-9a-fA-F]{64}$/),
    digest: z.string(),
    scheme: z.string().optional().meta({ description: 'Receipt digest scheme; must be quittance-receipt-v1 when present.' }),
  }),
  inputErrors: [
    { in: 'body', field: 'txHash', code: AnchorErrorCode.INVALID_TX_HASH, error: 'Invalid anchoring transaction hash' },
    digestMismatch,
  ],
  responses: {
    200: { description: 'Anchored invoice.', schema: success(Invoice) },
    202: {
      description: 'Transaction is not final; retry after the Retry-After interval.',
      schema: z.object({
        success: z.literal(false),
        code: z.string(),
        error: z.string(),
        retryAfterSeconds: z.number(),
      }),
    },
    ...errors(400, 404, 409, 500, 503),
    ...sessionErrors(),
  },
});

export const verifyAnchor = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/anchor/verify',
  operationId: 'verifyAnchor',
  summary: 'Recheck a recorded receipt anchor against Soroban RPC',
  tags: ['Anchoring'],
  headers: sellerSession,
  params: invoiceIdParams,
  responses: {
    200: {
      description: 'Recorded anchor verification result.',
      schema: success(z.object({
        verified: z.boolean(),
        txHash: z.string(),
        reason: z.string().optional(),
      })),
    },
    202: {
      description: 'Transaction is not final; retry after the Retry-After interval.',
      schema: z.object({
        success: z.literal(false),
        code: z.string(),
        error: z.string(),
        retryAfterSeconds: z.number(),
      }),
    },
    ...errors(404, 409, 503),
    ...sessionErrors(),
  },
});

export const getAnchorProof = defineRoute({
  method: 'get',
  path: '/api/invoices/:id/anchor-proof',
  operationId: 'getAnchorProof',
  summary: 'Merkle inclusion proof for a batch-anchored invoice (owner only)',
  tags: ['Anchoring'],
  headers: sellerSession,
  params: invoiceIdParams,
  responses: {
    200: { description: 'Batch root, leaf index and inclusion proof.', schema: success(BatchAnchorProof) },
    ...errors(404, 409, 500),
    ...sessionErrors(),
  },
});

export const prepareBatchAnchor = defineRoute({
  method: 'post',
  path: '/api/anchors/batch/prepare',
  operationId: 'prepareBatchAnchor',
  summary: 'Build the Merkle root and proofs for a seller batch',
  tags: ['Anchoring'],
  headers: sellerSession,
  body: z.object({ invoiceIds: z.array(z.string()).min(1) }),
  inputErrors: [
    { in: 'body', field: 'invoiceIds', code: 'BATCH_INELIGIBLE', error: 'Select at least one paid invoice' },
  ],
  responses: {
    200: { description: 'Prepared root and per-invoice proofs.', schema: success(BatchAnchorPlan) },
    ...errors(400, 404, 409, 500),
    ...sessionErrors(),
  },
});

export const anchorBatch = defineRoute({
  method: 'post',
  path: '/api/anchors/batch',
  operationId: 'anchorBatch',
  summary: 'Record a confirmed anchor_batch transaction',
  tags: ['Anchoring'],
  headers: sellerSession,
  body: z.object({
    invoiceIds: z.array(z.string()).min(1),
    txHash: z.string().regex(/^[0-9a-fA-F]{64}$/),
  }),
  inputErrors: [
    { in: 'body', field: 'invoiceIds', code: 'BATCH_INELIGIBLE', error: 'Select at least one paid invoice' },
    { in: 'body', field: 'txHash', code: AnchorErrorCode.INVALID_TX_HASH, error: 'Invalid anchoring transaction hash' },
  ],
  responses: {
    200: {
      description: 'Invoices marked with their batch proof.',
      schema: success(z.object({
        root: z.string(),
        leafCount: z.number().int().positive(),
        txHash: z.string(),
        invoices: z.array(Invoice),
      })),
    },
    202: {
      description: 'Transaction is not final; retry after the Retry-After interval.',
      schema: z.object({
        success: z.literal(false),
        code: z.string(),
        error: z.string(),
        retryAfterSeconds: z.number(),
      }),
    },
    ...errors(400, 404, 409, 500, 503),
    ...sessionErrors(),
  },
});

export const restoreAnchor = defineRoute({
  method: 'post',
  path: '/api/anchors/:id/restore',
  operationId: 'restoreAnchor',
  summary: 'Restore an archived on-chain receipt anchor (seller session, rate-limited)',
  description:
    'Used by the invoice seller when a receipt anchor entry has been archived on Soroban. ' +
    'Restores and extends the entry using the backend keeper account. Rate-limited per invoice and client.',
  tags: ['Anchoring'],
  params: invoiceIdParams,
  headers: sellerSession,
  responses: {
    200: {
      description: 'Anchor restored or already live.',
      schema: success(
        z.object({
          status: z.enum(['restored', 'already_live']),
          invoiceId: z.string(),
          ledgerKey: z.string(),
          liveUntilLedger: z.number().int(),
          approximateExpiresAt: isoDateTime,
          restoreTxHash: z.string().optional(),
          extendTxHash: z.string().optional(),
        }),
      ),
    },
    ...errors(400, 404, 429, 500, 503),
    ...sessionErrors(),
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
    ...errors(404, 429, 500, 503),
  },
});

export const duplicateInvoice = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/duplicate',
  operationId: 'duplicateInvoice',
  summary: 'Duplicate an invoice as a new pending invoice (owner only)',
  tags: TAGS,
  headers: sellerSession,
  params: invoiceIdParams,
  body: z.object({
    copyCustomerEmail: z.boolean().optional(),
  }),
  inputErrors: [
    { in: 'body', field: 'copyCustomerEmail', code: 'INVALID_COPY_CUSTOMER_EMAIL', error: 'copyCustomerEmail must be a boolean' },
  ],
  responses: {
    201: { description: 'The new invoice.', schema: success(DuplicateInvoiceResult) },
    ...errors(400, 403, 404),
    ...sessionErrors(),
  },
});

export const updateInvoice = defineRoute({
  method: 'patch',
  path: '/api/invoices/:id',
  operationId: 'updateInvoice',
  summary: 'Edit the description of a pending invoice (owner only)',
  description: 'Another seller\'s invoice is reported as 404 so the endpoint does not reveal which ids exist.',
  tags: TAGS,
  headers: sellerSession,
  params: invoiceIdParams,
  body: z.object({
    description: z.string().max(500),
  }),
  inputErrors: [
    {
      in: 'body',
      field: 'description',
      code: 'INVALID_DESCRIPTION',
      error: 'description must be a string of at most 500 characters',
    },
  ],
  responses: {
    200: { description: 'Updated invoice.', schema: success(Invoice) },
    ...errors(400, 404),
    ...sessionErrors(),
  },
});

export const cancelInvoice = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/cancel',
  operationId: 'cancelInvoice',
  summary: 'Void a pending invoice (owner only; idempotent)',
  tags: TAGS,
  headers: sellerSession,
  params: invoiceIdParams,
  responses: {
    200: { description: 'Cancelled invoice.', schema: success(Invoice) },
    ...errors(400, 403, 404),
    ...sessionErrors(),
  },
});

export const markUncollectible = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/uncollectible',
  operationId: 'markUncollectible',
  summary: 'Mark an invoice uncollectible (owner only; idempotent)',
  description: 'Another seller\'s invoice is reported as 404 so the endpoint does not reveal which ids exist.',
  tags: TAGS,
  headers: sellerSession,
  params: invoiceIdParams,
  responses: {
    200: { description: 'Updated invoice.', schema: success(Invoice) },
    ...errors(400, 403, 404),
    ...sessionErrors(),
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
  headers: sellerSession,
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
    ...errors(400, 401, 403, 404, 409, 429, 500, 503),
  },
});

export const extendInvoiceExpiry = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/extend-expiry',
  operationId: 'extendInvoiceExpiry',
  summary: 'Extend an unpaid invoice\'s expiry once (owner only)',
  tags: TAGS,
  headers: sellerSession,
  params: invoiceIdParams,
  body: z.object({
    expiresAt: z.string().min(1).meta({ format: 'date-time', description: 'New expiry; must be later than the current one.' }),
  }),
  inputErrors: [
    { in: 'body', field: 'expiresAt', when: 'missing', code: 'INVALID_EXPIRY', error: 'expiresAt is required' },
    { in: 'body', field: 'expiresAt', code: 'INVALID_EXPIRY', error: 'expiresAt must be an ISO date-time string' },
  ],
  responses: {
    200: { description: 'Updated invoice.', schema: success(Invoice) },
    ...errors(400, 403, 404),
    ...sessionErrors(),
  },
});

export const sep7Callback = defineRoute({
  method: 'post',
  path: '/api/sep7/callback/:invoiceId',
  operationId: 'sep7Callback',
  summary: 'Accept a wallet-signed SEP-7 callback envelope and settle the invoice',
  description:
    'Receives the signed transaction envelope a SEP-7 wallet posts (form field or JSON `xdr`; `signed_envelope_xdr` is also accepted). The envelope must be exactly one payment of the invoice (memo, destination, asset, amount, time bounds, network) and is submitted through Horizon. Idempotent per transaction hash; rate-limited per invoice.',
  tags: TAGS,
  params: z.object({ invoiceId: z.string().min(1).meta({ description: 'Invoice id.', example: EXAMPLE_INVOICE_ID }) }),
  body: z
    .object({
      xdr: z.string().min(1).optional().meta({ description: 'Base64 transaction envelope XDR (SEP-7 callback form field).' }),
      signed_envelope_xdr: z.string().min(1).optional(),
      signedXdr: z.string().min(1).optional(),
      signedEnvelopeXdr: z.string().min(1).optional(),
    })
    .passthrough()
    .meta({ id: 'Sep7CallbackRequest' }),
  responses: {
    200: {
      description: 'Payment recorded (or the same hash replayed).',
      schema: success(Invoice, {
        message: z.string(),
        txHash: z.string(),
        replayed: z.boolean(),
      }),
      example: {
        success: true,
        data: examplePaidInvoice,
        message: 'Payment settled on Stellar',
        txHash: EXAMPLE_TX_HASH,
        replayed: false,
      },
    },
    ...errors(400, 404, 429, 500, 502, 503),
  },
});

export const verifyPayment = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/verify',
  operationId: 'verifyPayment',
  summary: 'Verify a Stellar payment for an invoice',
  description:
    'Checks a classic payment on Horizon (success, memo, destination, amount, asset, time bounds, self-payment) or an escrow contract transaction on Soroban RPC (funded, released or refunded event matching the invoice key, token and amount), then records the resulting status.',
  tags: TAGS,
  params: invoiceIdParams,
  body: z.object({
    txHash: z.string().meta({ description: '64-character hex transaction hash.', example: EXAMPLE_TX_HASH }),
    submittedAt: z.number().int().nonnegative().optional().meta({ description: 'Unix time in milliseconds when the wallet submitted this transaction.' }),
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
    202: {
      description: 'The transaction may still be waiting for Horizon ingestion; retry the same hash after Retry-After.',
      schema: z.object({ success: z.literal(false), code: z.literal(VerifyErrorCode.TX_PENDING_INGESTION), error: z.string() }),
    },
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
    ...errors(404, 429, 500, 503),
  },
});

export const sponsorTrustline = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/sponsor-trustline',
  operationId: 'sponsorTrustline',
  summary: 'Get a reserve-sponsored trustline transaction for a payer',
  description:
    'Answers 404 unless a sponsor is configured. Returns a transaction, already signed by the sponsor, that opens the payer\'s trustline for the invoice asset with the reserve sponsored (begin sponsoring, change trust, end sponsoring). It does not pay the invoice. Per-payer and daily caps apply.',
  tags: TAGS,
  params: invoiceIdParams,
  body: z.object({ payerAddress: stellarPublicKeySchema }).strict(),
  responses: {
    200: {
      description: 'Sponsor-signed transaction for the payer to sign and submit.',
      schema: success(z.object({
        xdr: z.string(),
        txHash: z.string(),
        sponsor: z.string(),
        expiresAt: isoDateTime,
      })),
    },
    ...errors(400, 404, 409, 429, 503),
  },
});

export const confirmSponsoredTrustline = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/sponsor-trustline/confirm',
  operationId: 'confirmSponsoredTrustline',
  summary: 'Record the ledger of a submitted sponsored trustline',
  tags: TAGS,
  params: invoiceIdParams,
  body: z.object({ txHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  responses: {
    200: {
      description: 'Sponsorship recorded.',
      schema: success(z.object({ txHash: z.string(), ledger: z.number().int() })),
    },
    ...errors(400, 404, 409, 429, 503),
  },
});

export const verifyClaimable = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/claimable/verify',
  operationId: 'verifyClaimable',
  summary: 'Verify a claimable-balance payment, seller claim, or payer reclaim',
  description:
    'Public creation and payer reclaim verification for a claimable-balance payment. Seller claims require the owning seller session. A payer reclaim is accepted only after the invoice expiry plus the 30-day grace period.',
  tags: TAGS,
  headers: {
    Authorization: { description: 'Optional Bearer seller session token. Required when the seller claims the balance.', required: false },
  },
  params: invoiceIdParams,
  body: z.object({
    txHash: z.string().meta({ description: '64-character hex transaction hash.', example: EXAMPLE_TX_HASH }),
  }),
  responses: {
    200: {
      description: 'Claimable state recorded.',
      schema: success(Invoice, { message: z.string() }),
    },
    ...errors(400, 401, 403, 404, 409, 429, 500),
    ...sessionErrors(),
  },
});

export const refundInvoice = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/refund',
  operationId: 'refundInvoice',
  summary: 'Record an on-chain refund of a paid invoice (owner only)',
  description:
    'Verifies one successful Stellar payment or claimable-balance refund from the seller to the recorded payer, with the invoice refund reference as a text memo. Supports partial refunds up to the remaining refundable amount of the chosen payment; repeating the same transaction hash is idempotent.',
  tags: TAGS,
  headers: sellerSession,
  params: invoiceIdParams,
  body: z.object({
    refundTxHash: z.string().min(1),
    paymentTxHash: z.string().min(1).optional().meta({ description: 'Original payment being refunded. Required unless the invoice settles through escrow.' }),
    refundAmount: z.union([z.string(), z.number()]).optional().meta({ description: 'Positive amount, at most the remaining refundable amount of that payment. Required unless the invoice settles through escrow.' }),
  }),
  inputErrors: [
    { in: 'body', code: 'REFUND_FIELDS_REQUIRED', error: 'refundTxHash, paymentTxHash and refundAmount are required' },
  ],
  responses: {
    200: { description: 'Refund recorded; status is PARTIALLY_REFUNDED until the full amount is returned.', schema: success(Invoice, { message: z.string() }) },
    ...errors(400, 404, 409, 500),
    ...sessionErrors(),
  },
});


export const confirmEscrowInvoice = defineRoute({
  method: 'post',
  path: '/api/invoices/:id/escrow/confirm',
  operationId: 'confirmEscrowInvoice',
  summary: 'Record a verified escrow contract create call (owner only)',
  description:
    'Takes the seller from the session, the escrow contract and token contract from server configuration and the invoice key from the invoice id. Reads the create transaction over Soroban RPC and records its hash only after the create event matches the seller, key, contract, token and amount.',
  tags: TAGS,
  headers: sellerSession,
  params: invoiceIdParams,
  body: z.object({
    txHash: z.string().regex(/^[0-9a-fA-F]{64}$/).meta({ description: 'Escrow create transaction hash.', example: EXAMPLE_TX_HASH }),
  }),
  inputErrors: [
    { in: 'body', field: 'txHash', code: 'INVALID_TX_HASH', error: 'Invalid escrow create transaction hash' },
  ],
  responses: {
    200: { description: 'Escrow create call recorded.', schema: success(Invoice) },
    ...errors(400, 404, 500),
    ...sessionErrors(),
  },
});

export const syncEscrowEvents = defineRoute({
  method: 'post',
  path: '/api/escrow/sync',
  operationId: 'syncEscrowEvents',
  summary: 'Index escrow contract events from Soroban RPC (operator only)',
  description:
    'Requires `Authorization: Bearer <ESCROW_SYNC_TOKEN>`. Events are read only from the configured ESCROW_CONTRACT_ID and settle invoices by invoice key.',
  tags: TAGS,
  headers: {
    Authorization: { description: 'Bearer ESCROW_SYNC_TOKEN.', required: true },
  },
  body: z.object({
    startLedger: z.unknown().optional().meta({ description: 'First ledger to read (positive integer).', example: 1000 }),
    limit: z.unknown().optional().meta({ description: 'Events per page, 1 to 200 (default 100).', example: 100 }),
  }),
  responses: {
    200: {
      description: 'Counts of fetched, changed and skipped events.',
      schema: success(z.object({ fetched: z.number().int(), changed: z.number().int(), skipped: z.number().int() })),
    },
    ...errors(400, 401, 500, 503),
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
