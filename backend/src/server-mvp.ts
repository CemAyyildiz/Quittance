import express, { Application, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { requestId } from './middleware/request-id';
import { asyncHandler } from './middleware/async-handler';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { createInvoiceSchema } from './utils/validation';
import invoiceService from './services/invoice-memory.service';
import { generatePaymentQR, generateStellarPaymentQR, buildStellarPaymentUri } from './utils/qrcode';
import stellarService from './services/stellar.service';
import { rateLimitIfEnabled } from './middleware/rate-limit-stub';
import healthDetailRouter from './routes/health-detail';
import { toInvoiceDTO } from './utils/invoice-dto';
import { isDecimalEqual } from './utils/amount-compare';
import { VerifyErrorCode } from './utils/verify-errors';
import {
  assertInvoiceSettleable,
  runExpirySweep,
  startExpirySweep,
} from './utils/invoice-expiry';
import { paymentAssetMatchesInvoice } from './utils/verify-invoice-payment';
import { AppError } from './utils/api-errors';
import { error as logError, errorFields, info as logInfo } from './utils/log';

// Load environment variables
dotenv.config();

const app: Application = express();
const PORT = process.env.PORT || 3001;
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';
const ALLOW_SIMULATE = process.env.ALLOW_SIMULATE === 'true';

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
app.use((req: Request, res: Response, next: NextFunction) => {
  logInfo('request', {
    method: req.method,
    path: req.path,
    requestId: req.requestId,
  });
  next();
});

// Root endpoint
app.get('/', (req: Request, res: Response) => {
  res.json({
    name: 'Quittance API (MVP)',
    version: '1.0.0',
    status: 'running',
    mode: 'in-memory',
    documentation: '/api/health',
  });
});

// Health detail router (mounted before the simple health check)
app.use('/api', healthDetailRouter);

// Health check
app.get('/api/health', (req: Request, res: Response) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    service: 'Quittance API',
    mode: 'MVP - In-Memory Storage (Dynamic Seller)',
    message: 'Each user uses their own wallet for payments',
  });
});

// Create invoice
app.post('/api/invoices', asyncHandler(async (req: Request, res: Response) => {
  const validatedData = createInvoiceSchema.parse(req.body);
  const invoice = await invoiceService.createInvoice(validatedData);

  const paymentUrl = `${FRONTEND_URL}/pay/${invoice.id}`;
  const qrCodeDataUrl = await generatePaymentQR(paymentUrl);
  const stellarQrCode = await generateStellarPaymentQR(
    invoice.sellerPublicKey,
    invoice.amount.toString(),
    invoice.assetCode,
    invoice.memo,
    invoice.assetIssuer
  );
  const stellarPaymentUri = buildStellarPaymentUri(
    invoice.sellerPublicKey,
    invoice.amount.toString(),
    invoice.assetCode,
    invoice.memo,
    invoice.assetIssuer
  );

  res.status(201).json({
    success: true,
    data: {
      invoice: toInvoiceDTO(invoice),
      paymentUrl,
      qrCode: qrCodeDataUrl,
      stellarQrCode,
      stellarPaymentUri,
    },
  });
}));

// Registered before `/api/invoices/:id`: Express matches in registration
// order, so with `:id` first this route was shadowed and every request for
// it returned "Invoice not found".
// Get stats (scoped to seller)
app.get('/api/invoices/stats', asyncHandler(async (req: Request, res: Response) => {
  await runExpirySweep(invoiceService);

  const { sellerPublicKey } = req.query;

  if (!sellerPublicKey) {
    throw new AppError('SELLER_PUBLIC_KEY_REQUIRED');
  }

  const stats = await invoiceService.getInvoiceStats(sellerPublicKey as string);

  res.json({
    success: true,
    data: stats,
  });
}));

// Get invoice by ID
app.get('/api/invoices/:id', asyncHandler(async (req: Request, res: Response) => {
  // Swept on read as well as on the timer, so a lookup one second after
  // expiry cannot report a stale PENDING while waiting for the next sweep.
  await runExpirySweep(invoiceService);

  const { id } = req.params;
  const invoice = await invoiceService.getInvoiceById(id);

  if (!invoice) {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
  }

  res.json({
    success: true,
    data: toInvoiceDTO(invoice),
  });
}));

// Get all invoices (scoped by sellerPublicKey when provided)
app.get('/api/invoices', asyncHandler(async (req: Request, res: Response) => {
  await runExpirySweep(invoiceService);

  const { status, limit = 50, offset = 0, sellerPublicKey } = req.query;

  if (!sellerPublicKey) {
    throw new AppError('SELLER_PUBLIC_KEY_REQUIRED');
  }

  const invoices = await invoiceService.getInvoicesBySeller(
    sellerPublicKey as string,
    status as string | undefined,
    parseInt(limit as string),
    parseInt(offset as string)
  );

  res.json({
    success: true,
    data: invoices.map(toInvoiceDTO),
    pagination: {
      limit: parseInt(limit as string),
      offset: parseInt(offset as string),
      total: invoices.length,
    },
  });
}));

// Payment info
app.get('/api/invoices/:id/payment-info', asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const invoice = await invoiceService.getInvoiceById(id);

  if (!invoice) {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
  }

  const paymentUrl = `${FRONTEND_URL}/pay/${invoice.id}`;
  const qrCodeDataUrl = await generatePaymentQR(paymentUrl);
  const stellarQrCode = await generateStellarPaymentQR(
    invoice.sellerPublicKey,
    invoice.amount.toString(),
    invoice.assetCode,
    invoice.memo,
    invoice.assetIssuer
  );
  const stellarPaymentUri = buildStellarPaymentUri(
    invoice.sellerPublicKey,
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
}));

// Cancel invoice
app.post('/api/invoices/:id/cancel', asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const invoice = await invoiceService.cancelInvoice(id);

  res.json({
    success: true,
    data: toInvoiceDTO(invoice),
  });
}));

// Verify payment against Horizon (memo + amount + destination)
app.post('/api/invoices/:id/verify', asyncHandler(async (req: Request, res: Response) => {
  await runExpirySweep(invoiceService);

  const { id } = req.params;
  const { txHash } = req.body;

  if (!txHash) {
    throw new AppError(VerifyErrorCode.TX_HASH_REQUIRED);
  }

  const invoice = await invoiceService.getInvoiceById(id);

  if (!invoice) {
    throw new AppError(VerifyErrorCode.INVOICE_NOT_FOUND);
  }

  if (invoice.status === 'PAID') {
    throw new AppError(VerifyErrorCode.INVOICE_ALREADY_PAID);
  }

  // Expiry is decided before Horizon is contacted: a stale invoice is not
  // settleable no matter what the chain says, and there is no reason to
  // spend a Horizon round trip finding that out.
  const settleable = assertInvoiceSettleable(invoice);
  if (!settleable.ok) {
    throw new AppError(settleable.code);
  }

  const txDetails = await stellarService.getTransaction(txHash).catch((error) => {
    logError('Verify payment upstream failure', errorFields(error, { requestId: req.requestId }));
    throw new AppError(VerifyErrorCode.VERIFY_FAILED);
  });
  const transaction = txDetails.transaction;
  const paymentOp = txDetails.operations.find((op: any) => op.type === 'payment');

  if (!paymentOp) {
    throw new AppError(VerifyErrorCode.NO_PAYMENT_OPERATION);
  }

  if (transaction.memo !== invoice.memo) {
    throw new AppError(VerifyErrorCode.MEMO_MISMATCH);
  }

  if (paymentOp.to !== invoice.sellerPublicKey) {
    throw new AppError(VerifyErrorCode.DESTINATION_MISMATCH);
  }

  if (!isDecimalEqual(paymentOp.amount, String(invoice.amount))) {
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

  const updatedInvoice = await invoiceService.markAsPaid(
    id,
    txHash,
    paymentOp.from
  );

  res.json({
    success: true,
    data: toInvoiceDTO(updatedInvoice),
    message: 'Payment verified on Stellar',
  });
}));

// Simulate payment — only when ALLOW_SIMULATE=true (local testing)
app.post('/api/invoices/:id/simulate-payment', asyncHandler(async (req: Request, res: Response) => {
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

  const updatedInvoice = await invoiceService.markAsPaid(id, mockTxHash, mockPayerKey);

  res.json({
    success: true,
    data: toInvoiceDTO(updatedInvoice),
    message: 'Payment simulated successfully',
  });
}));


// Mock Stellar endpoints (MVP için)
app.get('/api/stellar/account', (req: Request, res: Response) => {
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

  app.listen(PORT, () => {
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
}

export default app;
