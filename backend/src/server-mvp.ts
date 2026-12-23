import express, { Application, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import cors from 'cors';
import dotenv from 'dotenv';
import { requestId } from './middleware/request-id';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { AppError } from './utils/api-errors';
import { error as logError, errorFields, info as logInfo } from './utils/log';
import {
  createInvoiceSchema,
  memoByteLengthSchema,
  stellarPublicKeySchema,
  verifyTxHashSchema,
} from './utils/validation';
import { textMemoMatchesInvoice } from './utils/memo-normalize';
import invoiceService from './services/invoice-memory.service';
import memoryStorage, { type Invoice } from './storage/memory-storage';
import { startMvpPaymentMonitor } from './services/mvp-payment-monitor';
import { generatePaymentQR, generateStellarPaymentQR, buildStellarPaymentUri } from './utils/qrcode';
import stellarService from './services/stellar.service';
import {
  rateLimitIfEnabled,
  sellerCreateRateLimit,
  invoiceVerifyRateLimit,
} from './middleware/rate-limit-stub';
import { healthDetailHandler } from './routes/health-detail';
import {
  toInvoiceDTO as mapInvoiceDTO,
  toStatusHistoryDTO,
} from './utils/invoice-dto';
import {
  addDecimalAmounts,
  amountToStroops,
  compareDecimals,
  isDecimalEqual,
} from './utils/amount-compare';
import { VerifyErrorCode } from './utils/verify-errors';
import {
  assertInvoiceSettleable,
  runExpirySweep,
  startExpirySweep,
} from './utils/invoice-expiry';
import {
  checkTransactionTimeBounds,
  feeBumpWrapsOnlyPayment,
  invoicePaymentOperation,
  isFeeBumpTransaction,
  isNestedFeeBump,
  isSelfPayment,
  paymentDestinationMatchesInvoice,
  paymentAssetMatchesInvoice,
  remainingInvoiceAmount,
} from './utils/verify-invoice-payment';
import { MAX_PAGE_LIMIT, parsePaginationQuery } from './utils/parse-pagination';
import {
  AnchorErrorCode,
  canonicalDigestMatches,
  computeCanonicalDigest,
  getAnchorContractId,
} from './utils/canonical-proof';
import { verifyAnchorTransaction } from './utils/anchor-transaction';
import { createInvoiceBackup } from './utils/invoice-backup';
import { isSmtpConfigured } from './utils/smtp';
import { getEmailOutbox, type EmailTemplate } from './email';
import { STELLAR_NETWORK } from './config/stellar';
import invoiceEvents from './events/invoice-event-bus';
import { createInvoiceEventRouter } from './events/invoice-event-stream';
import { startPgInvoiceEventFanout } from './events/pg-invoice-event-fanout';
import { pool } from './config/database';
import {
  IDEMPOTENCY_KEY_HEADER,
  buildIdempotencyFingerprint,
  createOnce,
  parseIdempotencyKey,
} from './utils/idempotency';
import { authorize, assertRoutePolicyCoverage, registerRoute } from './http/authorize';

// Load environment variables
dotenv.config();

const app: Application = express();
const PORT = process.env.PORT || 3001;

// Behind a reverse proxy (deploy/vps/nginx-quittance-api.conf), set
// TRUST_PROXY (e.g. "loopback" or "1") so req.ip is the browser's address
// rather than the proxy's. Per-client limits (rate limits, event-stream
// connection caps) are keyed on it.
if (process.env.TRUST_PROXY) {
  const raw = process.env.TRUST_PROXY;
  app.set(
    'trust proxy',
    raw === 'true' ? true : /^\d+$/.test(raw) ? Number(raw) : raw,
  );
}
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';
const ALLOW_SIMULATE = process.env.ALLOW_SIMULATE === 'true';

/** Map invoices through the DTO helper with the configured Stellar network. */
function toInvoiceDTO(
  invoice: Parameters<typeof mapInvoiceDTO>[0],
  options?: Parameters<typeof mapInvoiceDTO>[1],
) {
  return mapInvoiceDTO(invoice, { ...options, network: STELLAR_NETWORK });
}

// Middleware
app.use(cors({
  origin: FRONTEND_URL,
  credentials: true,
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Rate limiting (opt-in — enabled only when RATE_LIMIT_ENABLED=true)
app.use(rateLimitIfEnabled());
app.use(requestId);

// Request logging
app.use((req: Request, _res: Response, next: NextFunction) => {
  logInfo('request', {
    method: req.method,
    path: req.path,
    requestId: req.requestId,
  });
  next();
});

// Root endpoint
registerRoute(app, 'getRoot', (_req: Request, res: Response) => {
  res.json({
    name: 'Quittance API (MVP)',
    version: '1.0.0',
    status: 'running',
    mode: 'in-memory',
    documentation: '/api/health',
    smtp: isSmtpConfigured(),
  });
});

// Server-sent invoice events (issue #1259): GET /api/invoices/:id/events
// (public DTO fields only) and GET /api/events (one seller's invoices).
// Both routes use the shared policy table: public for one invoice, seller-any
// for the seller stream (the session supplies the seller public key).
const { router: invoiceEventRouter, hub: invoiceEventHub } = createInvoiceEventRouter<Invoice>({
  bus: invoiceEvents,
  getInvoice: (id) => invoiceService.getInvoiceById(id),
  expireIfDue: (invoice) => invoiceService.expireIfDue(invoice),
  toPublicDTO: (invoice) => toInvoiceDTO(invoice),
  toSellerDTO: (invoice) => toInvoiceDTO(invoice, { includePrivateContacts: true }),
  getSellerSnapshot: async (seller) => ({
    stats: (await invoiceService.getInvoiceStats(seller))[0] ?? {},
  }),
  authenticateSeller: (req) => req.sellerPublicKey ?? null,
});
app.use(
  '/api',
  (req, res, next) => {
    const policy = req.path === '/events' ? 'seller-any' : 'public';
    return authorize(policy)(req, res, next);
  },
  invoiceEventRouter,
);
export { invoiceEventHub };

// Health check
registerRoute(app, 'healthCheck', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    service: 'Quittance API',
    mode: 'MVP - In-Memory Storage (Dynamic Seller)',
    message: 'Each user uses their own wallet for payments',
    smtp: isSmtpConfigured(),
  });
});

// Health detail
registerRoute(app, 'healthCheckDetail', healthDetailHandler);

/** Builds the create-invoice response payload (shared by new creates and replays). */
async function buildCreateInvoiceResponse(invoice: any) {
  const paymentUrl = `${FRONTEND_URL}/pay/${invoice.id}`;
  const paymentDestination = invoice.sellerMuxedAddress || invoice.sellerPublicKey;
  const qrCodeDataUrl = await generatePaymentQR(paymentUrl);
  const stellarQrCode = await generateStellarPaymentQR(
    paymentDestination,
    invoice.amount.toString(),
    invoice.assetCode,
    invoice.memo,
    invoice.assetIssuer
  );
  const stellarPaymentUri = buildStellarPaymentUri(
    paymentDestination,
    invoice.amount.toString(),
    invoice.assetCode,
    invoice.memo,
    invoice.assetIssuer
  );

  return {
    invoice: toInvoiceDTO(invoice, { includePrivateContacts: true }),
    paymentUrl,
    qrCode: qrCodeDataUrl,
    stellarQrCode,
    stellarPaymentUri,
  };
}

// Create invoice (per-seller rate limit on by default).
// The seller session supplies the seller public key.
// An optional Idempotency-Key header makes a double submit safe: the same
// seller and key return the original invoice instead of minting a new memo.
registerRoute(
  app,
  'createInvoice',
  async (req: Request, res: Response) => {
    const parsedKey = parseIdempotencyKey(req.get(IDEMPOTENCY_KEY_HEADER));
    if (!parsedKey.ok) {
      throw new AppError('INVALID_IDEMPOTENCY_KEY');
    }

    const sellerPublicKey = req.sellerPublicKey!;
    const validatedData = createInvoiceSchema.parse(req.body);

    let invoice: any;
    let replayed = false;
    if (parsedKey.key) {
      const fingerprint = buildIdempotencyFingerprint({
        amount: validatedData.amount,
        assetCode: validatedData.assetCode,
        assetIssuer: validatedData.assetIssuer,
      });
      ({ invoice, replayed } = await createOnce(
        sellerPublicKey,
        parsedKey.key,
        (invoiceId) => invoiceService.getInvoiceById(invoiceId),
        () => invoiceService.createInvoice({ ...validatedData, sellerPublicKey }),
        undefined,
        fingerprint,
      ));
    } else {
      invoice = await invoiceService.createInvoice({ ...validatedData, sellerPublicKey });
    }

    if (replayed) {
      res.set('Idempotent-Replayed', 'true');
    }

    logInfo('Invoice created', {
      requestId: req.requestId,
      invoiceId: invoice.id,
    });

    res.status(201).json({
      success: true,
      data: await buildCreateInvoiceResponse(invoice),
    });
  },
  [sellerCreateRateLimit()],
);

const backupDate = z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid date');
const backupInvoice = z.object({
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
});

// The request body is the JSON array saved by the dashboard. Validate every
// row and every conflict before writing any row to the in-memory store.
// The seller session owns the imported rows.
registerRoute(app, 'importInvoices', (req: Request, res: Response) => {
  const sellerPublicKey = req.sellerPublicKey!;
  const parsed = z.array(backupInvoice).safeParse(req.body);
  if (!parsed.success) {
    throw new AppError('INVALID_BACKUP');
  }

  const rows = parsed.data;
  if (rows.some((row) => row.sellerPublicKey !== sellerPublicKey)) {
    throw new AppError('BACKUP_SELLER_MISMATCH');
  }

  const ids = new Set<string>();
  const memos = new Set<string>();
  const hashes = new Set<string>();
  const skippedIds: string[] = [];
  const newRows: Invoice[] = [];
  for (const row of rows) {
    if (ids.has(row.id)) {
      throw new AppError('BACKUP_DUPLICATE_ID');
    }
    ids.add(row.id);

    if (memoryStorage.getInvoiceById(row.id)) {
      skippedIds.push(row.id);
      continue;
    }

    if (memos.has(row.memo) || memoryStorage.getInvoiceByMemo(row.memo)) {
      throw new AppError('BACKUP_MEMO_IN_USE');
    }
    memos.add(row.memo);
    if (row.paymentTxHash) {
      if (hashes.has(row.paymentTxHash) || memoryStorage.getInvoiceByTxHash(row.paymentTxHash)) {
        throw new AppError('BACKUP_TX_HASH_IN_USE');
      }
      hashes.add(row.paymentTxHash);
    }
    const expiresAt = new Date(row.expiresAt);
    newRows.push({
      ...row,
      createdAt: new Date(row.createdAt),
      paidAt: row.paidAt ? new Date(row.paidAt) : undefined,
      refundedAt: row.refundedAt ? new Date(row.refundedAt) : undefined,
      expiresAt,
      originalExpiresAt: row.originalExpiresAt ? new Date(row.originalExpiresAt) : expiresAt,
      expiryExtended: row.expiryExtended ?? false,
      payments: row.payments?.map((payment) => ({
        ...payment,
        paidAt: new Date(payment.paidAt),
      })) ?? [],
      receivedAmount: row.receivedAmount ?? '0',
    });
  }

  memoryStorage.importInvoices(newRows.map((row) => ({
    ...row,
    payments: [],
    receivedAmount: '0',
  })));
  res.json({ success: true, data: { imported: newRows.length, skippedIds } });
});

// Registered before `/api/invoices/:id`: Express matches in registration
// order, so with `:id` first this route was shadowed and every request for
// it returned "Invoice not found".
// Get stats (scoped to the session seller)
registerRoute(app, 'getInvoiceStats', async (req: Request, res: Response) => {
  // Stats count a past-due PENDING invoice as expired by themselves.
  const stats = await invoiceService.getInvoiceStats(req.sellerPublicKey!);

  res.json({
    success: true,
    data: stats,
  });
});

// Register static export routes before `/api/invoices/:id` so their paths are
// not treated as invoice IDs.
registerRoute(app, 'exportInvoices', async (req: Request, res: Response) => {
  const sellerPublicKey = req.sellerPublicKey!;
  const includeCustomerEmail = req.query.includeCustomerEmail;
  if (
    includeCustomerEmail !== undefined &&
    (typeof includeCustomerEmail !== 'string' ||
      (includeCustomerEmail !== 'true' && includeCustomerEmail !== 'false'))
  ) {
    throw new AppError('INVALID_FILTER', {
      includeCustomerEmail: ['must be true or false'],
    });
  }

  const { invoices } = await invoiceService.getInvoicesBySeller(
    sellerPublicKey,
    undefined,
    MAX_PAGE_LIMIT,
  );
  const backup = createInvoiceBackup(
    invoices,
    sellerPublicKey,
    includeCustomerEmail === 'true',
  );

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="quittance-invoices.json"');
  res.setHeader('Cache-Control', 'private, no-store');
  return res.status(200).send(JSON.stringify(backup));
});

// Export invoices as CSV (scoped to the session seller)
function csvEscapeBackend(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

async function handleInvoiceCsvExport(req: Request, res: Response) {
  const sellerPublicKey = req.sellerPublicKey!;
  const { status } = req.query;

  const exportStatus = typeof status === 'string' && status ? status.toLowerCase() : 'paid';
  if (exportStatus !== 'paid' && exportStatus !== 'all') {
    throw new AppError('INVALID_FILTER', { status: ['must be "paid" or "all"'] });
  }

  const paidOnly = exportStatus === 'paid';
  const invoices: any[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  do {
    const page = await invoiceService.getInvoicesBySeller(
      sellerPublicKey,
      paidOnly ? 'PAID' : undefined,
      MAX_PAGE_LIMIT,
      cursor,
    );
    invoices.push(
      ...page.invoices.filter((invoice: any) => invoice.sellerPublicKey === sellerPublicKey),
    );
    cursor = page.nextCursor;

    if (cursor && seenCursors.has(cursor)) {
      throw new Error('Invoice CSV pagination did not advance');
    }
    if (cursor) seenCursors.add(cursor);
  } while (cursor);

  const headers = [
    'Invoice ID',
    'Invoice Number',
    'Created At',
    'Paid At',
    'Amount',
    'Asset',
    'Issuer',
    'Memo',
    'Payer',
    'Transaction Hash',
  ];

  const rows = invoices.map((inv: any) => [
    inv.id,
    inv.invoiceNumber || inv.number || inv.invoiceNo || '',
    inv.createdAt ? new Date(inv.createdAt).toISOString() : '',
    inv.paidAt ? new Date(inv.paidAt).toISOString() : '',
    inv.amount,
    inv.assetCode,
    inv.assetIssuer || '',
    inv.memo || '',
    inv.payerPublicKey || '',
    inv.status === 'PAID' ? inv.paymentTxHash || '' : '',
  ]);

  const csv = [headers.map(csvEscapeBackend).join(','), ...rows.map((row) => row.map(csvEscapeBackend).join(','))].join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${paidOnly ? 'quittance-paid-invoices' : 'quittance-invoices'}.csv"`,
  );
  res.send('\uFEFF' + csv);
}

registerRoute(app, 'exportInvoicesCsv', handleInvoiceCsvExport);
registerRoute(app, 'listInvoicesCsv', handleInvoiceCsvExport);

// Get invoice by ID
registerRoute(app, 'getInvoiceById', async (req: Request, res: Response) => {
  // Only this invoice is expired on read (if it is past due), so a lookup
  // one second after expiry cannot report a stale PENDING while waiting
  // for the timer; the expiry is also published to its event stream.
  const { id } = req.params;
  const invoice = await invoiceService.expireIfDue(await invoiceService.getInvoiceById(id));

  if (!invoice) {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
  }

  const sessionSeller = req.sellerPublicKey;
  const isSeller =
    typeof sessionSeller === 'string' &&
    sessionSeller.toLowerCase() === invoice.sellerPublicKey.toLowerCase();

  // The email delivery summary is seller-only, like the contact fields.
  const emailDelivery = isSeller
    ? (await getEmailOutbox().summaries([invoice.id]).catch(() => new Map())).get(invoice.id)
    : undefined;
  res.json({
    success: true,
    data: {
      ...toInvoiceDTO(invoice, { includePrivateContacts: isSeller }),
      ...(emailDelivery ? { emailDelivery } : {}),
    },
  });
});

// Get all invoices (scoped to the session seller)
registerRoute(app, 'listInvoices', async (req: Request, res: Response) => {
  // getInvoicesBySeller expires the seller's past-due invoices itself.
  const {
    status,
    assetCode,
    createdFrom,
    createdTo,
    cursor,
    search,
  } = req.query;

  const validStatuses = new Set([
    'PENDING',
    'PAID',
    'EXPIRED',
    'CANCELLED',
  ]);
  if (
    status !== undefined &&
    (typeof status !== 'string' ||
      !validStatuses.has(status.toUpperCase()))
  ) {
    throw new AppError('INVALID_STATUS_FILTER');
  }
  if (
    assetCode !== undefined &&
    (typeof assetCode !== 'string' || assetCode.trim().length === 0)
  ) {
    throw new AppError('INVALID_ASSET_FILTER');
  }

  const parseDateFilter = (
    value: string | string[] | undefined,
    endOfDay = false
  ): Date | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.length === 0) {
      throw new AppError('INVALID_DATE_FILTER');
    }

    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
    // Timestamps need an explicit timezone; otherwise Date uses the server's.
    if (!dateOnly && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
      throw new AppError('INVALID_DATE_FILTER');
    }

    const date = new Date(dateOnly ? `${value}T00:00:00.000Z` : value);
    if (Number.isNaN(date.getTime())) {
      throw new AppError('INVALID_DATE_FILTER');
    }

    if (dateOnly) {
      if (date.toISOString().slice(0, 10) !== value) {
        throw new AppError('INVALID_DATE_FILTER');
      }
      if (endOfDay) date.setUTCHours(23, 59, 59, 999);
    }

    return date;
  };

  const startDate = parseDateFilter(createdFrom as string | string[] | undefined);
  const endDate = parseDateFilter(
    createdTo as string | string[] | undefined,
    true
  );
  if (startDate && endDate && startDate > endDate) {
    throw new AppError('INVALID_DATE_RANGE');
  }

  if (cursor !== undefined && typeof cursor !== 'string') {
    throw new AppError('INVALID_CURSOR', { cursor: ['must be a single string value'] });
  }

  if (search !== undefined && typeof search !== 'string') {
    throw new AppError('INVALID_SEARCH', { search: ['must be a single string value'] });
  }

  const searchQuery = typeof search === 'string' ? search.trim() : '';
  if (searchQuery.length === 1) {
    throw new AppError('INVALID_SEARCH', { search: ['must be at least 2 characters'] });
  }

  // Reuse the shared parser so a limit above 100 is clamped, not honoured.
  const { limit } = parsePaginationQuery(req.query);

  const result = await invoiceService.getInvoicesBySeller(
    req.sellerPublicKey!,
    typeof status === 'string' ? status.toUpperCase() : undefined,
    limit,
    cursor,
    {
      assetCode:
        typeof assetCode === 'string'
          ? assetCode.trim().toUpperCase()
          : undefined,
      createdFrom: startDate,
      createdTo: endDate,
    },
    searchQuery || undefined
  );

  // Seller-scoped list: each invoice carries its email delivery summary.
  const deliveries = await getEmailOutbox()
    .summaries(result.invoices.map((invoice: any) => invoice.id))
    .catch(() => new Map());
  res.json({
    success: true,
    data: result.invoices.map((invoice: any) => ({
      ...toInvoiceDTO(invoice, { includePrivateContacts: true }),
      emailDelivery: deliveries.get(invoice.id),
    })),
    pagination: {
      limit: result.limit,
      nextCursor: result.nextCursor,
    },
  });
});

// Append-only status history. Seller-scoped: the payer's payment page never
// calls this endpoint and the rows deliberately carry no customer email.
registerRoute(app, 'getInvoiceHistory', async (req: Request, res: Response) => {
  const { id } = req.params;
  const history = await invoiceService.getStatusHistory(id);
  return res.json({ success: true, data: history.map(toStatusHistoryDTO) });
});

// Record a partial payment as its own history event. `verify` still requires
// the full amount; this endpoint is the explicit partial-payment transition.
// It is a seller-only write AND the hash must be a real, confirmed partial
// payment to this invoice, otherwise anyone could pad the seller's history.
registerRoute(app, 'recordPartialPayment', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { txHash } = req.body ?? {};

  const invoice = await invoiceService.getInvoiceById(id);
  if (!invoice) {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
  }
  if (invoice.status !== 'PENDING') {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_PENDING);
  }
  if (!txHash) {
    throw new AppError(VerifyErrorCode.TX_HASH_REQUIRED);
  }
  if (typeof txHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new AppError(VerifyErrorCode.INVALID_TX_HASH);
  }

  // A hash that already settled (or partially paid) another invoice cannot
  // be replayed here to manufacture history.
  const invoiceWithSameHash = await invoiceService.getInvoiceByTxHash(txHash);
  if (invoiceWithSameHash && invoiceWithSameHash.id !== invoice.id) {
    throw new AppError(VerifyErrorCode.TX_HASH_ALREADY_USED);
  }

  const settleable = assertInvoiceSettleable(invoice);
  if (!settleable.ok) {
    throw new AppError(settleable.code);
  }

  const txDetails = await stellarService.getTransaction(txHash);
  const transaction = txDetails.transaction;
  const paymentOp = txDetails.operations.find((op: any) => op.type === 'payment');

  if (!paymentOp) {
    throw new AppError(VerifyErrorCode.NO_PAYMENT_OPERATION);
  }

  const paymentSource = paymentOp.source_account ?? paymentOp.from;
  if (
    isSelfPayment(transaction.source_account, invoice.sellerPublicKey) ||
    isSelfPayment(paymentSource, invoice.sellerPublicKey)
  ) {
    throw new AppError(VerifyErrorCode.SELF_PAYMENT);
  }

  if (!textMemoMatchesInvoice(transaction.memo, transaction.memo_type ?? 'none', invoice.memo)) {
    throw new AppError(VerifyErrorCode.MEMO_MISMATCH);
  }

  if (paymentOp.to !== invoice.sellerPublicKey) {
    throw new AppError(VerifyErrorCode.DESTINATION_MISMATCH);
  }

  const opIsNative = paymentOp.asset_type === 'native';
  const opAsset = opIsNative ? 'XLM' : paymentOp.asset_code;
  if (
    !paymentAssetMatchesInvoice({
      paymentAsset: opAsset,
      invoiceAssetCode: invoice.assetCode,
      paymentAssetIssuer: paymentOp.asset_issuer,
      invoiceAssetIssuer: invoice.assetIssuer,
      paymentIsNative: opIsNative,
    })
  ) {
    throw new AppError(VerifyErrorCode.ASSET_MISMATCH);
  }

  // Partial means strictly between zero and the invoice total, compared in
  // integer stroops so one stroop is never rounded away.
  let paidStroops: bigint;
  let invoiceStroops: bigint;
  try {
    paidStroops = amountToStroops(paymentOp.amount);
    invoiceStroops = amountToStroops(invoice.amount);
  } catch {
    throw new AppError(VerifyErrorCode.AMOUNT_MISMATCH);
  }
  if (paidStroops <= 0n || paidStroops >= invoiceStroops) {
    throw new AppError(VerifyErrorCode.AMOUNT_MISMATCH, {
      amount: ['A partial payment must be more than zero and less than the invoice amount.'],
    });
  }

  const updated = await invoiceService.recordPartialPayment(id, txHash);
  return res.json({ success: true, data: toInvoiceDTO(updated) });
});

// Canonical digest the seller must write on chain. Offered only after payment
// and only to the owning seller; the server never signs anything.
registerRoute(app, 'getProofDigest', async (req: Request, res: Response) => {
  const { id } = req.params;
  const invoice = await invoiceService.getInvoiceById(id);

  if (!invoice) {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
  }
  if (invoice.status !== 'PAID') {
    throw new AppError(AnchorErrorCode.INVOICE_NOT_PAID);
  }

  return res.json({
    success: true,
    data: {
      invoiceId: invoice.id,
      digest: computeCanonicalDigest(invoice),
      contractId: getAnchorContractId() ?? null,
    },
  });
});

// Validate a proposed digest BEFORE the wallet is asked to sign anything.
// The frontend calls this with the digest it intends to submit on chain.
registerRoute(app, 'prepareAnchorProof', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { digest } = req.body ?? {};
  const invoice = await invoiceService.getInvoiceById(id);

  if (!invoice) {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
  }
  if (invoice.status !== 'PAID') {
    throw new AppError(AnchorErrorCode.INVOICE_NOT_PAID);
  }
  if (invoice.anchoringTxHash) {
    throw new AppError(AnchorErrorCode.ALREADY_ANCHORED);
  }
  if (!canonicalDigestMatches(invoice, digest)) {
    throw new AppError(AnchorErrorCode.DIGEST_MISMATCH);
  }

  return res.json({
    success: true,
    data: {
      invoiceId: invoice.id,
      digest,
      contractId: getAnchorContractId() ?? null,
    },
  });
});

// Record the hash of the seller-signed transaction that wrote the anchor.
// Seller-only, and the hash must be a confirmed anchor call for THIS invoice
// and digest: an unverified hash would let a caller record a fake anchor and
// permanently block the real one (an invoice anchors at most once).
registerRoute(app, 'anchorProof', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { digest, txHash } = req.body ?? {};
  const sellerPublicKey = req.sellerPublicKey!;

  const invoice = await invoiceService.getInvoiceById(id);
  if (!invoice) {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
  }
  if (!txHash || !/^[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new AppError('INVALID_TX_HASH');
  }

  const contractId = getAnchorContractId();
  if (!contractId) {
    throw new AppError('ANCHOR_CONTRACT_NOT_CONFIGURED');
  }

  let txDetails: any;
  try {
    txDetails = await stellarService.getTransaction(txHash);
  } catch {
    throw new AppError('ANCHOR_TX_NOT_FOUND');
  }

  const check = verifyAnchorTransaction({
    transaction: txDetails.transaction,
    operations: txDetails.operations,
    sellerPublicKey,
    contractId,
    invoiceId: invoice.id,
    digest,
  });
  if (!check.ok) {
    throw new AppError('ANCHOR_TX_MISMATCH', { reason: check.reason });
  }

  const updated = await invoiceService.anchorProof(id, digest, txHash);
  return res.json({ success: true, data: toInvoiceDTO(updated) });
});

// Get payment info
registerRoute(app, 'getPaymentInfo', async (req: Request, res: Response) => {
  const { id } = req.params;
  const invoice = await invoiceService.getInvoiceById(id);

  if (!invoice) {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
  }

  const paymentUrl = `${FRONTEND_URL}/pay/${invoice.id}`;
  const qrCodeDataUrl = await generatePaymentQR(paymentUrl);
  const stellarQrCode = await generateStellarPaymentQR(
    invoice.sellerMuxedAddress ?? invoice.sellerPublicKey,
    invoice.amount.toString(),
    invoice.assetCode,
    invoice.memo,
    invoice.assetIssuer
  );
  const stellarPaymentUri = buildStellarPaymentUri(
    invoice.sellerMuxedAddress ?? invoice.sellerPublicKey,
    invoice.amount.toString(),
    invoice.assetCode,
    invoice.memo,
    invoice.assetIssuer
  );

  res.json({
    success: true,
    data: {
      paymentUrl,
      qrCode: qrCodeDataUrl,
      stellarQrCode,
      stellarPaymentUri,
      invoice: toInvoiceDTO(invoice),
    },
  });
});

// Duplicate an invoice (owner only). The new invoice is always pending and unpaid.
registerRoute(app, 'duplicateInvoice', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { copyCustomerEmail = false } = req.body ?? {};

  if (typeof copyCustomerEmail !== 'boolean') {
    throw new AppError('INVALID_COPY_CUSTOMER_EMAIL');
  }

  const invoice = await invoiceService.duplicateInvoice(
    id,
    req.sellerPublicKey!,
    copyCustomerEmail,
  );
  const paymentUrl = `${FRONTEND_URL}/pay/${invoice.id}`;
  const stellarPaymentUri = buildStellarPaymentUri(
    invoice.sellerPublicKey,
    invoice.amount.toString(),
    invoice.assetCode,
    invoice.memo,
    invoice.assetIssuer,
  );

  res.status(201).json({
    success: true,
    data: {
      invoice: toInvoiceDTO(invoice, { includePrivateContacts: true }),
      paymentUrl,
      stellarPaymentUri,
    },
  });
});

// Cancel invoice (owning seller only; idempotent)
registerRoute(app, 'cancelInvoice', async (req: Request, res: Response) => {
  await runExpirySweep(invoiceService);

  const { id } = req.params;
  const invoice = await invoiceService.cancelInvoice(id, req.sellerPublicKey!);

  res.json({
    success: true,
    data: toInvoiceDTO(invoice),
  });
});

// Mark an invoice uncollectible (owning seller only; idempotent).
registerRoute(app, 'markUncollectible', async (req: Request, res: Response) => {
  const { id } = req.params;
  const invoice = await invoiceService.markUncollectible(id, req.sellerPublicKey!);
  res.json({ success: true, data: toInvoiceDTO(invoice) });
});

// Send invoice via email (SMTP). Email is delivery only, not a login.
registerRoute(app, 'sendInvoiceEmail', async (req: Request, res: Response) => {
  // Queues the email (issue #1261): the response never waits on SMTP. 202
  // carries the message id; repeating the request returns the same message.
  const { id } = req.params;
  const { template, resend } = req.body ?? {};
  const invoice = await invoiceService.getInvoiceById(id);

  if (!invoice) {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
  }

  if (
    template !== undefined &&
    (typeof template !== 'string' ||
      !(['invoice_issued', 'payment_reminder', 'receipt'] as string[]).includes(template))
  ) {
    throw new AppError('INVALID_TEMPLATE');
  }

  const { message, duplicate } = await getEmailOutbox().enqueueManual(invoice, {
    template: template as EmailTemplate | undefined,
    resend: resend === true,
  });

  res.status(202).json({
    success: true,
    data: {
      messageId: message.id,
      template: message.template,
      status: message.status,
      duplicate,
    },
  });
});

// One-click unsubscribe from the link in every email (no session needed;
// the link is signed for one seller and one address). GET for browsers,
// POST for mail clients (RFC 8058 List-Unsubscribe-Post).
async function handleUnsubscribe(req: Request, res: Response) {
  const token = req.query.token ?? req.body?.token;
  const page = (title: string, body: string) =>
    `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${title}</title></head>` +
    `<body style="font-family:Arial,sans-serif;max-width:480px;margin:40px auto;color:#333">` +
    `<h1 style="font-size:20px">${title}</h1><p>${body}</p></body></html>`;
  res.setHeader('Cache-Control', 'no-store');
  try {
    const claim = await getEmailOutbox().unsubscribe(token);
    if (!claim) {
      return res
        .status(400)
        .type('html')
        .send(page('Link not valid', 'This unsubscribe link is invalid or incomplete.'));
    }
    return res
      .status(200)
      .type('html')
      .send(page('Unsubscribed', 'You will no longer receive emails from this seller through Quittance.'));
  } catch (error) {
    logError('Unsubscribe failed', errorFields(error, { requestId: req.requestId }));
    return res.status(500).type('html').send(page('Something went wrong', 'Please try the link again later.'));
  }
}

registerRoute(app, 'unsubscribeEmailGet', handleUnsubscribe);
registerRoute(app, 'unsubscribeEmailPost', handleUnsubscribe);

// Seller email preferences: receipt to the customer and notice to the seller
// when an invoice is paid. Scoped to the session seller.
registerRoute(app, 'getEmailPreferences', async (req: Request, res: Response) => {
  const preferences = await getEmailOutbox().getPreferences(req.sellerPublicKey!);
  res.json({ success: true, data: { ...preferences, smtpConfigured: getEmailOutbox().isConfigured() } });
});

registerRoute(app, 'updateEmailPreferences', async (req: Request, res: Response) => {
  const { receiptOnPaid, notifySellerOnPaid } = req.body ?? {};
  if (
    (receiptOnPaid !== undefined && typeof receiptOnPaid !== 'boolean') ||
    (notifySellerOnPaid !== undefined && typeof notifySellerOnPaid !== 'boolean')
  ) {
    throw new AppError('INVALID_PREFERENCES');
  }
  const preferences = await getEmailOutbox().setPreferences(req.sellerPublicKey!, {
    ...(receiptOnPaid !== undefined ? { receiptOnPaid } : {}),
    ...(notifySellerOnPaid !== undefined ? { notifySellerOnPaid } : {}),
  });
  res.json({ success: true, data: preferences });
});

// The outbox worker sends queued email in the background (not under test,
// where suites drive it with runOnce()).
if (process.env.NODE_ENV !== 'test') {
  getEmailOutbox().start();
}

// Extend invoice expiry once (owning seller only; pending or expired unpaid)
registerRoute(app, 'extendInvoiceExpiry', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { expiresAt } = req.body ?? {};

  if (!expiresAt) {
    throw new AppError('INVALID_EXPIRY', { expiresAt: ['is required'] });
  }

  const invoice = await invoiceService.extendExpiry(id, req.sellerPublicKey!, expiresAt);

  res.json({
    success: true,
    data: toInvoiceDTO(invoice),
  });
});

// Verify payment against Horizon (memo + amount + destination).
// Per-invoice rate limit is on by default and short-circuits before Horizon.
registerRoute(
  app,
  'verifyPayment',
  async (req: Request, res: Response) => {
    try {
      await runExpirySweep(invoiceService);

      const { id } = req.params;
      const { txHash } = req.body ?? {};

      if (!txHash) {
        throw new AppError(VerifyErrorCode.TX_HASH_REQUIRED);
      }
      const reportedNetwork =
        typeof req.body.network === 'string'
          ? req.body.network.trim().toUpperCase()
          : typeof req.body.networkPassphrase === 'string'
            ? req.body.networkPassphrase.trim()
            : undefined;
      const reportedKind =
        reportedNetwork === 'TESTNET' ||
        reportedNetwork === 'Test SDF Network ; September 2015' ||
        (reportedNetwork?.includes?.('TESTNET') ?? false)
          ? 'TESTNET'
          : reportedNetwork === 'PUBLIC' ||
              reportedNetwork === 'Public Global Stellar Network; September 2015' ||
              (reportedNetwork?.includes?.('PUBLIC') ?? false)
            ? 'PUBLIC'
            : undefined;
      const configuredKind =
        STELLAR_NETWORK?.trim().toUpperCase() === 'PUBLIC' ? 'PUBLIC' : 'TESTNET';
      if (reportedKind && reportedKind !== configuredKind) {
        throw new AppError(VerifyErrorCode.NETWORK_MISMATCH);
      }

      const invoice = await invoiceService.getInvoiceById(id);

      if (!invoice) {
        throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
      }

      if (invoice.status === 'PAID') {
        throw new AppError(VerifyErrorCode.INVOICE_ALREADY_PAID);
      }

      if (invoice.status === 'UNCOLLECTIBLE') {
        throw new AppError(VerifyErrorCode.INVOICE_NOT_PENDING);
      }
      const hashValidation = verifyTxHashSchema.safeParse(txHash);
      if (!hashValidation.success) {
        throw new AppError(VerifyErrorCode.INVALID_TX_HASH);
      }

      // A hash that already settled another invoice cannot settle this one, no
      // matter that the memo and amount match. Checked after the already-paid
      // guard so retrying this invoice is not reported as a reuse, and before
      // Horizon so a known hash never costs a round trip. The response names the
      // problem only: no other invoice (or its customer email) is returned.
      const invoiceWithSameHash = await invoiceService.getInvoiceByTxHash(txHash);
      if (invoiceWithSameHash) {
        throw new AppError(VerifyErrorCode.TX_HASH_ALREADY_USED);
      }

      // Expiry is decided before Horizon is contacted: a stale invoice is not
      // settleable no matter what the chain says, and there is no reason to
      // spend a Horizon round trip finding that out.
      const settleable = assertInvoiceSettleable(invoice);
      if (!settleable.ok) {
        throw new AppError(settleable.code);
      }

      let txDetails: { transaction: any; operations: any[] };
      try {
        txDetails = await stellarService.getTransaction(txHash);
      } catch (error: any) {
        const status = error?.response?.status ?? error?.status;
        if (status === 404 || error?.code === 'TX_NOT_FOUND') {
          throw new AppError(VerifyErrorCode.TX_NOT_FOUND);
        }
        throw error;
      }
      const transaction = txDetails.transaction;

      // Horizon also returns transactions that were included in a ledger but
      // failed. Only `successful === true` counts, and it is checked before any
      // operation, memo or amount comparison. For a fee-bump Horizon reports the
      // inner transaction's result here.
      if (transaction?.successful !== true) {
        throw new AppError(VerifyErrorCode.TX_FAILED);
      }

      // A fee bump is allowed only when it wraps exactly the invoice payment.
      // Reject a nested fee bump and any inner operation that is not a payment
      // before trusting the operation list.
      const isFeeBump = isFeeBumpTransaction(transaction);
      if (
        isFeeBump &&
        (isNestedFeeBump(transaction) || !feeBumpWrapsOnlyPayment(txDetails.operations))
      ) {
        throw new AppError(VerifyErrorCode.INVALID_FEE_BUMP);
      }

      const paymentOp = invoicePaymentOperation(txDetails.operations);

      if (!paymentOp) {
        throw new AppError(VerifyErrorCode.NO_PAYMENT_OPERATION);
      }

      // A payment must carry a ledger sequence; otherwise we would store
      // Number(undefined) and mark the invoice paid without a real anchor.
      const ledgerSequence = Number(
        transaction?.ledger_sequence ?? transaction?.ledger_attr ?? transaction?.ledger,
      );
      if (!Number.isFinite(ledgerSequence) || ledgerSequence <= 0) {
        throw new AppError(VerifyErrorCode.MISSING_LEDGER_SEQUENCE);
      }

      // The transaction must be bound by the invoice expiry, and must have been
      // included in a ledger no later than it, however early this request came.
      const timeBounds = checkTransactionTimeBounds({
        invoiceExpiresAt: invoice.expiresAt,
        tx: transaction,
      });
      if (!timeBounds.ok) {
        throw new AppError(timeBounds.code);
      }

      // A seller can otherwise pay their own invoice and produce a proof that a
      // client paid. The memo and amount match, so this is the only check that
      // catches it. Horizon reports the inner transaction source for a fee-bump,
      // so a fee-bumped self-payment is still rejected.
      const paymentSource = paymentOp.source_account ?? paymentOp.from;
      if (
        (!isFeeBump && isSelfPayment(transaction.source_account, invoice.sellerPublicKey)) ||
        isSelfPayment(paymentSource, invoice.sellerPublicKey)
      ) {
        throw new AppError(VerifyErrorCode.SELF_PAYMENT);
      }

      // Horizon reports the inner memo on the fee-bump transaction itself, but
      // fall back to the inner object for a receipt that only nests it there.
      const transactionMemo = isFeeBump
        ? transaction.memo ?? (transaction.inner_transaction as any)?.memo
        : transaction.memo;
      const transactionMemoType = isFeeBump
        ? transaction.memo_type ?? (transaction.inner_transaction as any)?.memo_type
        : transaction.memo_type;

      // Only a text memo equal to the invoice memo settles it: a hash, id or
      // missing memo leaves the invoice pending.
      if (!textMemoMatchesInvoice(transactionMemo, transactionMemoType ?? 'none', invoice.memo)) {
        throw new AppError(VerifyErrorCode.MEMO_MISMATCH);
      }

      if (!paymentDestinationMatchesInvoice({
        paymentTo: paymentOp.to,
        paymentToMuxed: paymentOp.to_muxed,
        paymentToMuxedId: paymentOp.to_muxed_id,
        invoiceSellerPublicKey: invoice.sellerPublicKey,
        invoiceSellerMuxedAddress: invoice.sellerMuxedAddress,
      })) {
        throw new AppError(VerifyErrorCode.DESTINATION_MISMATCH);
      }

      const receivedAmount = String(invoice.receivedAmount ?? '0');
      const remainingAmount = remainingInvoiceAmount(invoice.amount, receivedAmount);
      if (
        compareDecimals(paymentOp.amount, '0') <= 0 ||
        compareDecimals(paymentOp.amount, remainingAmount) > 0 ||
        (paymentOp.type === 'path_payment_strict_receive' && !isDecimalEqual(paymentOp.amount, remainingAmount))
      ) {
        throw new AppError(VerifyErrorCode.AMOUNT_MISMATCH);
      }

      // A Stellar asset is the pair (code, issuer). Comparing codes alone would
      // let any testnet token called USDC settle a USDC invoice, so the issuer is
      // compared too; the rules live in `paymentAssetMatchesInvoice` so this
      // handler and the pure matcher cannot drift apart.
      const opIsNative = paymentOp.asset_type === 'native';
      const opAsset = opIsNative ? 'XLM' : paymentOp.asset_code;

      if (
        !paymentAssetMatchesInvoice({
          paymentAsset: opAsset,
          invoiceAssetCode: invoice.assetCode,
          paymentAssetIssuer: paymentOp.asset_issuer,
          invoiceAssetIssuer: invoice.assetIssuer,
          paymentIsNative: opIsNative,
        })
      ) {
        throw new AppError(VerifyErrorCode.ASSET_MISMATCH);
      }

      // The inner source of a fee-bump is the real payer; `paymentOp.from`
      // alone would store the outer fee-bump account.
      const payerPublicKey = paymentOp.source_account ?? paymentOp.from;

      const nextReceivedAmount = addDecimalAmounts(receivedAmount, paymentOp.amount);
      const isPaid = compareDecimals(nextReceivedAmount, String(invoice.amount)) === 0;
      const updatedInvoice = await invoiceService.recordPayment(
        id,
        {
          txHash,
          amount: paymentOp.amount,
          payerPublicKey,
          ledger: ledgerSequence,
          paidAt: transaction.created_at ? new Date(transaction.created_at) : new Date(),
        },
        nextReceivedAmount,
        isPaid,
      );

      res.json({
        success: true,
        data: toInvoiceDTO(updatedInvoice),
        message: isPaid ? 'Payment verified on Stellar' : 'Partial payment recorded on Stellar',
      });
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      logError('Verify payment error', errorFields(error, {
        requestId: req.requestId,
        invoiceId: req.params.id,
      }));
      throw new AppError(VerifyErrorCode.VERIFY_FAILED);
    }
  },
  [invoiceVerifyRateLimit()],
);

// Record an on-chain reversal. The owning seller session supplies the
// identity; every payment field is checked against the paid invoice.
registerRoute(app, 'refundInvoice', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { refundTxHash } = req.body ?? {};
  const sellerPublicKey = req.sellerPublicKey!;
  if (!refundTxHash) {
    throw new AppError('REFUND_FIELDS_REQUIRED');
  }

  const invoice = await invoiceService.getInvoiceById(id);
  if (!invoice) {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
  }
  if (invoice.status === 'REFUNDED') {
    throw new AppError('ALREADY_REFUNDED');
  }
  if (invoice.status !== 'PAID' || !invoice.payerPublicKey) {
    throw new AppError('INVOICE_NOT_PAID');
  }
  if (await invoiceService.getInvoiceByTxHash(refundTxHash)) {
    throw new AppError('TX_HASH_ALREADY_USED');
  }

  const { transaction, operations } = await stellarService.getTransaction(refundTxHash);
  const paymentOp = operations.find((op: any) => op.type === 'payment');
  if (!paymentOp) {
    throw new AppError('NO_PAYMENT_OPERATION');
  }
  const refundSource = paymentOp.source_account ?? paymentOp.from;
  const opIsNative = paymentOp.asset_type === 'native';
  const opAsset = opIsNative ? 'XLM' : paymentOp.asset_code;
  const ledger = Number(
    transaction?.ledger_sequence ?? transaction?.ledger_attr ?? transaction?.ledger,
  );
  const valid =
    transaction.memo === invoice.memo &&
    refundSource === sellerPublicKey &&
    paymentOp.to === invoice.payerPublicKey &&
    isDecimalEqual(paymentOp.amount, String(invoice.amount)) &&
    Number.isFinite(ledger) && ledger > 0 &&
    paymentAssetMatchesInvoice({
      paymentAsset: opAsset,
      invoiceAssetCode: invoice.assetCode,
      paymentAssetIssuer: paymentOp.asset_issuer,
      invoiceAssetIssuer: invoice.assetIssuer,
      paymentIsNative: opIsNative,
    });

  if (!valid) {
    throw new AppError('REFUND_MISMATCH');
  }

  const updated = await invoiceService.markAsRefunded(
    id,
    refundTxHash,
    ledger,
    transaction.created_at ? new Date(transaction.created_at) : undefined,
  );
  return res.json({ success: true, data: toInvoiceDTO(updated), message: 'Refund verified on Stellar' });
});

// Simulate payment — only when ALLOW_SIMULATE=true (local testing)
registerRoute(app, 'simulatePayment', async (req: Request, res: Response) => {
  if (!ALLOW_SIMULATE) {
    throw new AppError('ENDPOINT_NOT_FOUND');
  }

  const { id } = req.params;
  const invoice = await invoiceService.getInvoiceById(id);

  if (!invoice) {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
  }

  if (invoice.status === 'PAID') {
    throw new AppError(VerifyErrorCode.INVOICE_ALREADY_PAID);
  }

  if (invoice.status !== 'PENDING') {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_PENDING);
  }

  const mockTxHash = `MOCK_TX_${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).substr(2, 8).toUpperCase()}`;
  const mockPayerKey = 'GXXXSIMULATEDPAYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';

  const updatedInvoice = await invoiceService.markAsPaid(id, mockTxHash, mockPayerKey, 1);

  res.json({
    success: true,
    data: toInvoiceDTO(updatedInvoice),
    message: 'Payment simulated successfully',
  });
});

// Mock Stellar endpoint (dev only)
registerRoute(app, 'getStellarAccount', (req: Request, res: Response) => {
  const { publicKey } = req.query;
  res.json({
    success: true,
    data: {
      publicKey: publicKey || 'EXAMPLE',
      balances: [
        { assetCode: 'XLM', balance: '1000.0000000' },
      ],
      sequence: '12345678',
      subentryCount: 0,
    },
  });
});

// The startup assertion refuses to boot when a registered route has no policy.
assertRoutePolicyCoverage(app);

// Error handling middleware
app.use(errorHandler);

// 404 handler
app.use(notFoundHandler);

// Start server
//
// Listening (and the sweep timer) are skipped under test so the module can be
// imported by supertest without binding a port or leaving a timer running.
if (process.env.NODE_ENV !== 'test') {
  startExpirySweep(invoiceService);
  startMvpPaymentMonitor(invoiceService, stellarService);

  // With Postgres, several API instances may serve one database: fan events
  // out between them so a stream on one instance sees changes made on another.
  const stopFanout = process.env.DATABASE_URL
    ? startPgInvoiceEventFanout({
        bus: invoiceEvents,
        connectionString: process.env.DATABASE_URL,
        ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
        notify: (sql, params) => pool.query(sql, params),
        loadInvoice: (id) => invoiceService.getInvoiceById(id),
      })
    : async () => undefined;

  const server = app.listen(PORT, () => {
    /* eslint-disable no-console */
    console.log('\n🚀 Quittance Backend (MVP Mode)');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`✅ Server running on port ${PORT}`);
    console.log(`📍 API: http://localhost:${PORT}/api`);
    console.log(`🏥 Health: http://localhost:${PORT}/api/health`);
    console.log(`💾 Storage: In-Memory (No Database)`);
    console.log(`💰 Dynamic Seller: Each user uses their own wallet!`);
    console.log(`🌐 Frontend: ${FRONTEND_URL}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
    /* eslint-enable no-console */
  });

  // Event streams never end on their own, so server.close() would wait on
  // them forever: end them first (browsers reconnect, to another instance if
  // there is one), then stop accepting requests.
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    // eslint-disable-next-line no-console
    console.log(`${signal} received, closing event streams and server`);
    invoiceEventHub.closeAll();
    void stopFanout();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

export default app;
