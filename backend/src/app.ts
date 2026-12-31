import express, { Application, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { StrKey, extractBaseAddress } from '@stellar/stellar-sdk';
import cors from 'cors';
import { createHash, timingSafeEqual } from 'crypto';
import { requestId } from './middleware/request-id';
import { securityHeaders } from './middleware/security-headers';
import { lookupIssuerDomain, IssuerDomainError } from './utils/stellar-toml';
import { VERSION } from './generated/build-info';
import { registerRoute } from './routes/define-route';
import * as defs from './routes/definitions';
import { backupInvoice } from './routes/definitions/invoices';
import { buildOpenApiDocument } from './openapi/build-document';
import { createStellarReadRouter } from './routes/stellar-read';
import logger, { errorFields } from './utils/log';
import { requestLogging } from './middleware/request-logging';
import { metricsHandler } from './utils/metrics';
import {
  createInvoiceSchema,
  parseAmount,
  memoByteLengthSchema,
  stellarPublicKeySchema,
  verifyTxHashSchema,
  type CreateInvoiceInput,
} from './utils/validation';
import { MemoError } from './utils/memo';
import { textMemoMatchesInvoice } from './utils/memo-normalize';
import defaultInvoiceService, { BatchInvoiceError, createInvoiceService, type BatchRowError } from './services/invoice.service';
import defaultMemoryStorage, { MemoryStorage, type Invoice, type InvoiceRefund } from './storage/memory-storage';
import { generatePaymentQR, generateStellarPaymentQR, configuredSep7Signing } from './utils/qrcode';
import { buildSep7InvoiceRequests } from './utils/sep7';
import defaultStellarService, {
  HorizonUnavailableError,
  UnfundedAccountError,
} from './services/stellar.service';
import {
  rateLimitIfEnabled,
  sellerCreateRateLimit,
  sellerBatchCreateRateLimit,
  invoiceVerifyRateLimit,
  anchorRestoreRateLimit,
  anonymousReadRateLimit,
  emailSendRateLimit,
  rateLimitStub,
} from './middleware/rate-limit-stub';
import healthDetailRouter from './routes/health-detail';
import webhookRouter from './routes/webhooks';
import {
  toInvoiceDTO as mapInvoiceDTO,
  toStatusHistoryDTO,
} from './utils/invoice-dto';
import {
  addDecimalAmounts,
  amountToStroops,
  compareDecimals,
  isDecimalEqual,
  subtractDecimalAmounts,
} from './utils/amount-compare';
import { VerifyErrorCode, VerifyErrorMessages } from './utils/verify-errors';
import {
  assertInvoiceSettleable,
  runExpirySweep,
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
  AnchorError,
  AnchorErrorCode,
  canonicalDigestMatches,
  RECEIPT_DIGEST_SCHEME,
  computeCanonicalDigest,
  getAnchorContractId,
} from './utils/canonical-proof';
import { verifyAnchorTransaction, verifyBatchAnchorTransaction } from './utils/anchor-transaction';
import { getBatchAnchorProof, planBatchAnchor, recordBatchAnchor } from './services/batch-anchor.service';
import { registerProofPdfRoutes } from './pdf/proof-routes';
import { createInvoiceBackup } from './utils/invoice-backup';
import recurringIndexingService, { RecurringIndexingService } from './services/recurring-indexing.service';
import { SorobanRpcClient } from './services/soroban-rpc-client';
import { EscrowIndexingService } from './services/escrow-indexing.service';
import {
  configuredEscrowContractId,
  configuredEscrowTokenContract,
  escrowInvoiceKeyFor,
  inspectEscrowCreateTransaction,
  inspectEscrowTransaction,
} from './utils/escrow-rpc';
import { getStorage } from './storage/storage-factory';
import { isSmtpConfigured } from './utils/smtp';
import { getRefundReference } from './utils/refund-reference';
import { EmailOutboxError, getEmailOutbox, type EmailTemplate } from './email';
import { NETWORK_PASSPHRASE, STELLAR_NETWORK } from './config/stellar';
import { getConfig } from './config/env';
import { createSellerAuthRouter } from './routes/seller-auth';
import { createPayerReceiptsRouter } from './routes/payer-receipts';
import { SIMULATED_PAYER_PUBLIC_KEY } from './utils/payer-lookup';
import { loadAuthConfig } from './services/auth.service';
import {
  authenticateSellerToken, optionalSellerSession, requireSellerSession,
} from './middleware/seller-session';
import { getSessionStore, setSessionDatabase } from './storage/session-store';
import { getSellerDelegateStore, setSellerDelegateDatabase, MAX_DELEGATES_PER_SELLER } from './storage/seller-delegates';
import { isDelegateRole } from './auth/seller-roles';
import { withSellerDelegation } from './middleware/seller-delegation';
import invoiceEvents from './events/invoice-event-bus';
import { createInvoiceEventRouter } from './events/invoice-event-stream';
import { startPgInvoiceEventFanout } from './events/pg-invoice-event-fanout';
import { pool } from './config/database';
import { getSellerProfileHandler, putSellerProfileHandler } from './routes/seller-profile';
import { readSellerProfile } from './storage/seller-profile-storage';
import ttlKeeper, { TtlKeeperError } from './services/ttl-keeper.service';
import { applySellerProfile } from './utils/seller-profile';
import { type ClaimableInvoice, verifyClaimableCreation } from './utils/claimable-settlement';
import { processSep7Callback, Sep7CallbackError } from './services/sep7-callback.service';
import {
  FeeSponsorError,
  feeSponsorService,
  feeSponsorshipConfigured,
  feeSponsorshipEnabled,
} from './services/fee-sponsor.service';
import {
  confirmSponsoredTrustline,
  issueSponsoredTrustline,
  sponsorshipConfigured,
  sponsorshipEnabled,
  SponsorshipError,
} from './services/trustline-sponsor';
import {
  IDEMPOTENCY_KEY_HEADER,
  IdempotencyConflictError,
  buildIdempotencyFingerprint,
  createOnce,
  parseIdempotencyKey,
  createBatchOnce,
  buildBatchIdempotencyFingerprint,
} from './utils/idempotency';
import { batchConfigFromEnv, validateBatchGuard } from './utils/batch-create-guard';

export interface AppDependencies {
  invoiceService?: typeof defaultInvoiceService;
  memoryStorage?: MemoryStorage;
  stellarService?: typeof defaultStellarService;
}

async function checkAnchorOnChain(input: {
  txHash: string;
  sellerPublicKey: string;
  contractId: string;
  invoiceId: string;
  digest: string;
}): Promise<{ ok: true } | { ok: false; reason: string; pending?: boolean }> {
  const rpc = new SorobanRpcClient();
  const transaction = await rpc.getTransaction(input.txHash);
  if (transaction.status === 'FAILED') return { ok: false, reason: 'TX_FAILED' };

  if (transaction.status === 'SUCCESS') {
    const check = verifyAnchorTransaction({
      ...input,
      status: transaction.status,
      envelopeXdr: transaction.envelopeXdr,
    });
    if (!check.ok) return check;
  }

  const storedAnchor = await rpc.getAnchor(input.contractId, input.sellerPublicKey, input.invoiceId);
  if (
    storedAnchor?.invoiceId === input.invoiceId &&
    storedAnchor.digest.toLowerCase() === input.digest.toLowerCase()
  ) return { ok: true };
  if (transaction.status === 'NOT_FOUND') return { ok: false, reason: 'TX_NOT_FINAL', pending: true };
  return {
    ok: false,
    reason: storedAnchor === null
      ? 'ANCHOR_STATE_MISSING'
      : storedAnchor.invoiceId !== input.invoiceId
        ? 'WRONG_INVOICE'
        : 'WRONG_DIGEST',
  };
}

export function createApp(dependencies: AppDependencies = {}) {
  const config = getConfig();
  const memoryStorage = dependencies.memoryStorage ?? (dependencies.invoiceService ? defaultMemoryStorage : new MemoryStorage());
  const invoiceService = dependencies.invoiceService ?? (config.databaseUrl
    ? createInvoiceService()
    : createInvoiceService(async () => memoryStorage));
  const stellarService = dependencies.stellarService ?? defaultStellarService;

  const authConfig = loadAuthConfig(process.env, NETWORK_PASSPHRASE);
  setSessionDatabase(pool);
  setSellerDelegateDatabase(pool);

  // Seller routes take the seller from a verified wallet session (see
  // routes/seller-auth.ts), never from a sellerPublicKey in the request.
  const sellerSessionOnly = requireSellerSession(authConfig);
  const sellerOnly = withSellerDelegation(sellerSessionOnly);
  // Public routes that show extra fields to the signed-in owner.
  const sellerIfPresent = withSellerDelegation(optionalSellerSession(authConfig), { optional: true });

  /** The session account itself, or a muxed (M...) address of that account. */
  function isOwnedSellerAddress(address: unknown, account: string | undefined): boolean {
    if (!account || typeof address !== 'string') return false;
    if (address === account) return true;
    return StrKey.isValidMed25519PublicKey(address) && extractBaseAddress(address) === account;
  }

  function invoiceBelongsToSeller(
    invoice: { sellerPublicKey: string } | null | undefined,
    account: string | undefined,
  ): boolean {
    return Boolean(invoice && account && invoice.sellerPublicKey === account);
  }

  const INVOICE_NOT_FOUND_BODY = {
    success: false,
    code: 'INVOICE_NOT_FOUND',
    error: 'Invoice not found',
  } as const;

  /** The invoice in `:id` when it belongs to the session seller, else null. */
  async function loadOwnedInvoice(req: Request): Promise<Invoice | null> {
    const invoice = await invoiceService.getInvoiceById(req.params.id);
    return invoiceBelongsToSeller(invoice, req.sellerAccount) ? (invoice as Invoice) : null;
  }

  /**
   * Runs after sellerOnly on `/api/invoices/:id/...` seller routes, before the
   * input is validated. A missing invoice and another seller's invoice get the
   * same 404, so the response does not reveal which ids exist.
   */
  function ownedInvoice(req: Request, res: Response, next: NextFunction): void {
    loadOwnedInvoice(req).then((invoice) => {
      if (!invoice) {
        res.status(404).json(INVOICE_NOT_FOUND_BODY);
        return;
      }
      res.locals.invoice = invoice;
      next();
    }, next);
  }

  const app: Application = express();

  // Behind a reverse proxy (deploy/vps/nginx-quittance-api.conf), set
  // TRUST_PROXY (e.g. "loopback" or "1") so req.ip is the browser's address
  // rather than the proxy's. Per-client limits (rate limits, event-stream
  // connection caps) are keyed on it.
  if (config.trustProxy) {
    const raw = config.trustProxy;
    app.set(
      'trust proxy',
      raw === 'true' ? true : /^\d+$/.test(raw) ? Number(raw) : raw,
    );
  }
  const FRONTEND_URL = config.frontendUrl;
  const ALLOW_SIMULATE = config.allowSimulate;

  /** Map invoices through the DTO helper with the configured Stellar network. */
  function toInvoiceDTO(
    invoice: Parameters<typeof mapInvoiceDTO>[0],
    options?: Parameters<typeof mapInvoiceDTO>[1],
  ) {
    return { ...mapInvoiceDTO(invoice, { ...options, network: STELLAR_NETWORK }),
      ...(sponsorshipEnabled(invoice as Invoice) ? { sponsorshipEnabled: true } : {}),
      ...(feeSponsorshipEnabled(invoice as Invoice) ? { feeSponsorshipEnabled: true } : {}),
    };
  }

  // Do not advertise the framework.
  app.disable('x-powered-by');

  // Middleware
  app.use(securityHeaders);
  app.use(cors({
    origin: FRONTEND_URL,
    credentials: true,
  }));

  app.use('/api/invoices/batch', (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'POST') return next();
    sellerOnly(req, res, (error?: unknown) => {
      if (error) return next(error);
      const { maxBodyBytes, maxCount } = batchConfigFromEnv();
      const contentLength = Number(req.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
        return res.status(413).json({ success: false, code: 'BATCH_TOO_LARGE', error: `Batch request body exceeds ${maxBodyBytes} bytes (maximum ${maxCount} invoices per batch).`, requestId: req.requestId });
      }
      return express.json({ limit: maxBodyBytes })(req, res, next);
    });
  });
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Rate limiting (opt-in — enabled only when RATE_LIMIT_ENABLED=true)
  app.use(rateLimitIfEnabled());
  app.use(requestId);

  // Request logging + HTTP metrics (one structured line per request, on completion)
  app.use(requestLogging);
  // Prometheus metrics; 404 unless METRICS_TOKEN is set (see deploy/vps/README.md)
  registerRoute(app, defs.system.getMetrics, metricsHandler);

  app.use('/api/auth', createSellerAuthRouter(authConfig));
  app.use('/api/payer/receipts', createPayerReceiptsRouter(authConfig));
  app.use('/api/webhooks', sellerOnly, webhookRouter);

  registerRoute(app, defs.delegation.listSellerMemberships, sellerSessionOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const account = req.sellerAccount as string;
      const delegated = await getSellerDelegateStore().listForDelegate(account);
      res.json({
        success: true,
        data: [
          { sellerAccount: account, role: 'owner' },
          ...delegated.map((row) => ({ sellerAccount: row.sellerAccount, role: row.role })),
        ],
      });
    } catch (error) {
      next(error);
    }
  });
  const delegateDTO = (row: { delegateAccount: string; role: string; createdAt: Date }) => ({ account: row.delegateAccount, role: row.role, createdAt: row.createdAt.toISOString() });
  registerRoute(app, defs.delegation.listSellerDelegates, sellerOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rows = await getSellerDelegateStore().list(req.sellerAccount as string);
      res.json({ success: true, data: rows.map(delegateDTO) });
    } catch (error) {
      next(error);
    }
  });
  registerRoute(app, defs.delegation.putSellerDelegate, sellerOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const seller = req.sellerAccount as string;
      const account = req.body?.account;
      const role = req.body?.role;
      if (typeof account !== 'string' || !StrKey.isValidEd25519PublicKey(account) || !isDelegateRole(role)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_DELEGATE',
          error: 'account must be a Stellar public key and role must be viewer, operator or manager',
        });
      }
      if (account === seller) {
        return res.status(400).json({ success: false, code: 'INVALID_DELEGATE', error: 'A seller cannot delegate to itself' });
      }
      const store = getSellerDelegateStore();
      if (!(await store.get(seller, account)) && (await store.count(seller)) >= MAX_DELEGATES_PER_SELLER) {
        return res.status(409).json({ success: false, code: 'TOO_MANY_DELEGATES', error: 'This seller has the maximum number of delegates' });
      }
      const row = await store.upsert(seller, account, role);
      return res.status(201).json({ success: true, data: delegateDTO(row) });
    } catch (error) {
      return next(error);
    }
  });
  registerRoute(app, defs.delegation.deleteSellerDelegate, sellerOnly, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const account = req.params.account;
      if (!StrKey.isValidEd25519PublicKey(account)) {
        return res.status(400).json({ success: false, code: 'INVALID_DELEGATE', error: 'Invalid delegate account' });
      }
      const removed = await getSellerDelegateStore().remove(req.sellerAccount as string, account);
      if (!removed) {
        return res.status(404).json({ success: false, code: 'DELEGATE_NOT_FOUND', error: 'Delegate not found' });
      }
      return res.json({ success: true, data: { account } });
    } catch (error) {
      return next(error);
    }
  });

  // Root endpoint
  registerRoute(app, defs.system.getRoot, (req: Request, res: Response) => {
    res.json({
      name: 'Quittance API (MVP)',
      version: VERSION,
      status: 'running',
      mode: 'in-memory',
      documentation: '/api/health',
      smtp: isSmtpConfigured(),
    });
  });

  // Server-sent invoice events (issue #1259): GET /api/invoices/:id/events
  // (public DTO fields only) and GET /api/events (one seller's invoices).
  const { router: invoiceEventRouter, hub: invoiceEventHub } = createInvoiceEventRouter<Invoice>({
    bus: invoiceEvents,
    getInvoice: (id) => invoiceService.getInvoiceById(id),
    expireIfDue: (invoice) => invoiceService.expireIfDue(invoice),
    toPublicDTO: (invoice) => toInvoiceDTO(invoice),
    toSellerDTO: (invoice) => toInvoiceDTO(invoice, { includePrivateContacts: true }),
    getSellerSnapshot: async (seller) => ({
      stats: (await invoiceService.getInvoiceStats(seller))[0] ?? {},
    }),
    // The seller stream needs a seller session. EventSource cannot send
    // headers, so this route also reads the token from `access_token`.
    authenticateSeller: async (req) => {
      if (!authConfig) return null;
      const header = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '');
      const token = header ? header[1] : req.query.access_token;
      if (typeof token !== 'string' || !token) return null;
      try {
        return (await authenticateSellerToken(authConfig, token)).account;
      } catch {
        return null;
      }
    },
  });
  app.use('/api', invoiceEventRouter);


  // Health detail router (mounted before the simple health check)
  app.use('/api', healthDetailRouter);

  // OpenAPI 3.1 document, built from the same definitions that validate the
  // routes below (and identical to the committed backend/openapi.json).
  let openApiDocument: ReturnType<typeof buildOpenApiDocument> | undefined;
  registerRoute(app, defs.system.getOpenApiDocument, (req: Request, res: Response) => {
    openApiDocument ??= buildOpenApiDocument();
    res.json(openApiDocument);
  });

  // Health check
  registerRoute(app, defs.system.getHealth, (req: Request, res: Response) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      service: 'Quittance API',
      version: VERSION,
      mode: 'MVP - In-Memory Storage (Dynamic Seller)',
      message: 'Each user uses their own wallet for payments',
      smtp: isSmtpConfigured(),
    });
  });

  // Verified-issuer lookup (stellar.toml), done here so the browser never has to
  // connect to arbitrary issuer domains. See utils/stellar-toml.ts.
  // Each lookup can reach Horizon and an issuer's web server, so it is limited
  // per client on top of the per-issuer cache.
  const issuerDomainLimiter = rateLimitStub({ windowMs: 60_000, maxRequests: 30 });
  registerRoute(app, defs.assets.getIssuerDomain, issuerDomainLimiter, async (req: Request, res: Response) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const issuer = stellarPublicKeySchema.safeParse(req.query.issuer);
    if (!/^[A-Za-z0-9]{1,12}$/.test(code) || !issuer.success) {
      return res.status(400).json({ success: false, error: 'Invalid code or issuer' });
    }
    try {
      const domain = await lookupIssuerDomain(code, issuer.data, {
        loadHomeDomain: async (address) => (await stellarService.loadAccount(address)).home_domain,
      });
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.json({ success: true, data: { domain } });
    } catch (error) {
      const detail = error instanceof IssuerDomainError ? error.message : 'Lookup failed';
      return res.status(502).json({ success: false, error: detail });
    }
  });

  /** Builds the create-invoice response payload (shared by new creates and replays). */
  function payableInvoiceAmount(invoice: any): string {
    const remaining = remainingInvoiceAmount(invoice.amount, invoice.receivedAmount ?? '0');
    return compareDecimals(remaining, '0') > 0 ? remaining : String(invoice.amount);
  }

  function buildInvoiceSep7Requests(invoice: any) {
    return buildSep7InvoiceRequests({
      invoiceId: invoice.id,
      destination: invoice.sellerMuxedAddress || invoice.sellerPublicKey,
      amount: payableInvoiceAmount(invoice),
      assetCode: invoice.assetCode,
      assetIssuer: invoice.assetIssuer,
      memo: invoice.memo,
      expiresAt: invoice.expiresAt,
      apiPublicUrl: config.apiPublicUrl,
      networkPassphrase: NETWORK_PASSPHRASE,
      network: STELLAR_NETWORK,
      signing: configuredSep7Signing(),
    });
  }

  async function buildCreateInvoiceResponse(invoice: any) {
    const paymentUrl = `${FRONTEND_URL}/pay/${invoice.id}`;
    const paymentDestination = invoice.sellerMuxedAddress || invoice.sellerPublicKey;
    const qrCodeDataUrl = await generatePaymentQR(paymentUrl);
    const payableAmount = payableInvoiceAmount(invoice);
    const { stellarPaymentUri, stellarTxUri } = buildInvoiceSep7Requests(invoice);
    const stellarQrCode = await generateStellarPaymentQR(
      paymentDestination,
      payableAmount,
      invoice.assetCode,
      invoice.memo,
      invoice.assetIssuer
    );
    const response: any = {
      invoice: toInvoiceDTO(invoice, { includePrivateContacts: true }),
      paymentUrl,
      qrCode: qrCodeDataUrl,
      stellarQrCode,
      stellarPaymentUri,
      stellarTxUri,
    };

    // Include payee split info if this is an escrow invoice
    if (invoice.payees && invoice.payees.length > 0) {
      response.payees = invoice.payees.map((p: any) => ({
        address: p.address,
        bps: p.bps,
      }));
    }

    return response;
  }

  // Create invoice (per-seller rate limit on by default).
  // An optional Idempotency-Key header makes a double submit safe: the same
  // seller and key return the original invoice instead of minting a new memo.
  registerRoute(app, defs.invoices.createInvoice, sellerOnly, sellerCreateRateLimit(), async (req: Request, res: Response) => {
    try {
      if (!isOwnedSellerAddress(req.body?.sellerPublicKey, req.sellerAccount)) {
        return res.status(403).json({
          success: false,
          code: 'SELLER_MISMATCH',
          error: 'sellerPublicKey must be the signed-in seller account',
        });
      }

      const parsedKey = parseIdempotencyKey(req.get(IDEMPOTENCY_KEY_HEADER));
      if (!parsedKey.ok) {
        return res.status(400).json({
          success: false,
          error: parsedKey.error,
        });
      }

      // Saved seller settings fill in defaults (asset, expiry, name, muxed
      // address) and limit the accepted assets. Looked up for the session seller.
      const profile = await readSellerProfile(STELLAR_NETWORK, req.sellerAccount!);
      const validatedData: CreateInvoiceInput = createInvoiceSchema.parse(
        applySellerProfile(req.body ?? {}, profile),
      );
      if (validatedData.settlement === 'escrow') {
        // The escrow contract and the token contract come only from server
        // configuration: a seller must not choose the contracts a payer is asked
        // to authorise. The key is derived from the invoice id and the create
        // hash is only recorded after an RPC check.
        const escrowContractId = configuredEscrowContractId();
        const tokenContractAddress = configuredEscrowTokenContract(validatedData.assetCode);
        if (!escrowContractId) {
          return res.status(503).json({
            success: false,
            code: 'ESCROW_NOT_CONFIGURED',
            error: 'Escrow settlement is not configured on this server',
          });
        }
        if (!tokenContractAddress) {
          return res.status(400).json({
            success: false,
            code: 'ESCROW_ASSET_NOT_SUPPORTED',
            error: 'Escrow settlement is not available for this asset',
          });
        }
        validatedData.escrowContractId = escrowContractId;
        validatedData.tokenContractAddress = tokenContractAddress;
        validatedData.escrowInvoiceKey = undefined;
        validatedData.escrowCreateTxHash = undefined;
      }

      let invoice: any;
      let replayed = false;
      if (parsedKey.key) {
        const fingerprint = buildIdempotencyFingerprint({
          amount: validatedData.amount,
          assetCode: validatedData.assetCode,
          assetIssuer: validatedData.assetIssuer,
          payees: validatedData.payees,
          feeSponsorshipEnabled: validatedData.feeSponsorshipEnabled,
        });
        ({ invoice, replayed } = await createOnce(
          validatedData.sellerPublicKey,
          parsedKey.key,
          (invoiceId) => invoiceService.getInvoiceById(invoiceId),
          () => invoiceService.createInvoice(validatedData),
          undefined,
          fingerprint,
        ));
      } else {
        invoice = await invoiceService.createInvoice(validatedData);
      }

      if (replayed) {
        res.set('Idempotent-Replayed', 'true');
      }

      logger.info('Invoice created', {
        requestId: req.requestId,
        invoiceId: invoice.id,
      });

      res.status(201).json({
        success: true,
        data: await buildCreateInvoiceResponse(invoice),
      });
    } catch (error: any) {
      logger.error('Create invoice error', {
        requestId: req.requestId,
        invoiceId: null,
        ...errorFields(error),
      });
      const isHttpError =
        error instanceof MemoError || error instanceof IdempotencyConflictError;
      res.status(isHttpError ? error.status : 400).json({
        success: false,
        ...(isHttpError ? { code: error.code } : {}),
        error: error.message || 'Failed to create invoice',
      });
    }
  });

  registerRoute(app, defs.invoices.createInvoiceBatch, sellerOnly, sellerBatchCreateRateLimit(), async (req: Request, res: Response) => {
    try {
      const sellerAccount = req.sellerAccount!;
      const parsedKey = parseIdempotencyKey(req.get(IDEMPOTENCY_KEY_HEADER));
      if (!parsedKey.ok) {
        return res.status(400).json({ success: false, code: 'INVALID_IDEMPOTENCY_KEY', error: parsedKey.error, rowErrors: [] });
      }

      const body = req.body as { sellerPublicKey?: unknown; invoices?: unknown } | null;
      if (
        body?.sellerPublicKey !== undefined &&
        body?.sellerPublicKey !== null &&
        body?.sellerPublicKey !== '' &&
        !isOwnedSellerAddress(body.sellerPublicKey, sellerAccount)
      ) {
        return res.status(403).json({
          success: false,
          code: 'SELLER_MISMATCH',
          error: 'sellerPublicKey must be the signed-in seller account',
          rowErrors: [],
        });
      }
      if (!Array.isArray(body?.invoices)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_BATCH',
          error: 'invoices must be an array of invoice inputs',
          rowErrors: [],
        });
      }

      const rows = body.invoices as unknown[];
      const config = batchConfigFromEnv();
      // Count is checked before validating any row, so an oversize batch is
      // rejected without per-row work (the body-size pre-check above runs
      // before parsing at all).
      if (rows.length === 0 || rows.length > config.maxCount) {
        const guard = validateBatchGuard(
          rows.map(() => 1n),
          config.maxCount,
          config.maxTotalStroops,
        );
        return res.status(400).json({
          success: false,
          code: guard.ok ? 'EmptyBatch' : guard.code,
          error: guard.ok
            ? 'Batch contains no invoice amounts.'
            : `${guard.message} Maximum is ${config.maxCount} invoices per batch.`,
          rowErrors: [],
        });
      }

      // Saved seller settings fill in defaults (asset, expiry, name, muxed
      // address) and limit the accepted assets, as on the single create.
      const profile = await readSellerProfile(STELLAR_NETWORK, sellerAccount);
      const validated: CreateInvoiceInput[] = [];
      const rowErrors: BatchRowError[] = [];

      rows.forEach((row, index) => {
        const fields: Record<string, string[]> = {};
        const input =
          row && typeof row === 'object' && !Array.isArray(row)
            ? { ...(row as Record<string, unknown>) }
            : row;
        if (input && typeof input === 'object') {
          const rowSeller = (input as Record<string, unknown>).sellerPublicKey;
          if (rowSeller === undefined || rowSeller === null || rowSeller === '') {
            (input as Record<string, unknown>).sellerPublicKey = sellerAccount;
          } else if (!isOwnedSellerAddress(rowSeller, sellerAccount)) {
            fields.sellerPublicKey = [
              'Invoice seller must match the signed-in seller account.',
            ];
          }
        }
        let withProfile: unknown = input;
        if (input && typeof input === 'object' && Object.keys(fields).length === 0) {
          try {
            withProfile = applySellerProfile(input as Record<string, unknown>, profile);
          } catch (profileError: any) {
            fields.assetCode = [profileError?.message || 'The seller does not accept this asset.'];
          }
        }
        const parsed = createInvoiceSchema.safeParse(withProfile);
        if (parsed.success && parsed.data.settlement === 'escrow') {
          // Escrow invoices need the per-invoice contract create and confirm
          // steps, with contracts taken from server configuration.
          fields.settlement = ['Escrow invoices cannot be created in a batch.'];
        }
        if (!parsed.success) {
          for (const issue of parsed.error.issues) {
            const field = issue.path.length > 0 ? String(issue.path[0]) : '_row';
            (fields[field] ??= []).push(issue.message);
          }
        }
        if (Object.keys(fields).length > 0) {
          rowErrors.push({ index, fields });
        } else if (parsed.success) {
          validated.push(parsed.data);
        }
      });

      if (rowErrors.length > 0) {
        return res.status(400).json({
          success: false,
          code: 'BATCH_VALIDATION_FAILED',
          error: 'Some rows are invalid; no invoices were created.',
          rowErrors,
        });
      }

      const amountsStroops = validated.map(
        (invoice) => parseAmount(invoice.amount)?.stroops ?? 0n,
      );
      const guard = validateBatchGuard(amountsStroops, config.maxCount, config.maxTotalStroops);
      if (!guard.ok) {
        return res.status(400).json({
          success: false,
          code: guard.code,
          error: guard.message,
          rowErrors: [],
        });
      }

      let invoices: any[];
      let replayed = false;
      if (parsedKey.key) {
        ({ invoices, replayed } = await createBatchOnce(
          sellerAccount,
          parsedKey.key,
          (invoiceId) => invoiceService.getInvoiceById(invoiceId),
          () => invoiceService.createInvoiceBatch(validated),
          undefined,
          buildBatchIdempotencyFingerprint(validated),
        ));
      } else {
        invoices = await invoiceService.createInvoiceBatch(validated);
      }

      if (replayed) {
        res.set('Idempotent-Replayed', 'true');
      }
      logger.info('Invoice batch created', {
        requestId: req.requestId,
        invoiceId: null,
      });

      return res.status(201).json({
        success: true,
        data: {
          count: invoices.length,
          invoices: invoices.map((invoice) => ({
            invoice: toInvoiceDTO(invoice, { includePrivateContacts: true }),
            paymentUrl: `${FRONTEND_URL}/pay/${invoice.id}`,
            stellarPaymentUri: buildInvoiceSep7Requests(invoice).stellarPaymentUri,
            ...(invoice.payees && invoice.payees.length > 0
              ? {
                  payees: invoice.payees.map((payee: any) => ({
                    address: payee.address,
                    bps: payee.bps,
                  })),
                }
              : {}),
          })),
        },
      });
    } catch (error: any) {
      logger.error('Create invoice batch error', {
        requestId: req.requestId,
        invoiceId: null,
        ...errorFields(error),
      });
      if (error instanceof BatchInvoiceError) {
        return res.status(error.status).json({
          success: false,
          code: error.code,
          error: error.message,
          rowErrors: error.rowErrors,
        });
      }
      const isHttpError =
        error instanceof MemoError || error instanceof IdempotencyConflictError;
      return res.status(isHttpError ? error.status : 400).json({
        success: false,
        code: isHttpError ? error.code : 'BATCH_CREATE_FAILED',
        error: error.message || 'Failed to create invoice batch',
        rowErrors: [],
      });
    }
  });

  // The backup row schema (backupInvoice) lives in routes/definitions/invoices.ts
  // so the OpenAPI document and this handler share it.
  // The request body is the JSON array saved by the dashboard. Validate every
  // row and every conflict before writing any row. Reads and the write go
  // through the invoice service, so the rows land in the active store
  // (Postgres when DATABASE_URL is set) rather than always in memory.
  registerRoute(app, defs.invoices.importInvoices, sellerOnly, async (req: Request, res: Response) => {
    const seller = req.sellerAccount;
    const parsed = z.array(backupInvoice).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, code: 'INVALID_BACKUP', error: 'Invalid invoice backup' });
    }

    const rows = parsed.data;
    if (rows.some((row) => row.sellerPublicKey !== seller)) {
      return res.status(403).json({ success: false, code: 'SELLER_MISMATCH', error: 'Backup contains invoices for another seller' });
    }

    const ids = new Set<string>();
    const memos = new Set<string>();
    const hashes = new Set<string>();
    const skippedIds: string[] = [];
    const newRows: Invoice[] = [];
    try {
      for (const row of rows) {
        if (ids.has(row.id)) {
          return res.status(400).json({ success: false, error: 'Backup contains duplicate invoice IDs' });
        }
        ids.add(row.id);

        if (await invoiceService.getInvoiceById(row.id)) {
          skippedIds.push(row.id);
          continue;
        }

        if (memos.has(row.memo) || await invoiceService.getInvoiceByMemo(row.memo)) {
          return res.status(400).json({ success: false, error: 'Backup contains a memo already in use' });
        }
        memos.add(row.memo);
        if (row.paymentTxHash) {
          if (hashes.has(row.paymentTxHash) || await invoiceService.getInvoiceByTxHash(row.paymentTxHash)) {
            return res.status(400).json({ success: false, error: 'Backup contains a payment hash already in use' });
          }
          hashes.add(row.paymentTxHash);
        }
        for (const refund of row.refunds ?? []) {
          if (hashes.has(refund.txHash) || await invoiceService.getInvoiceByTxHash(refund.txHash)) {
            return res.status(400).json({ success: false, error: 'Backup contains a refund hash already in use' });
          }
          hashes.add(refund.txHash);
        }
        const expiresAt = new Date(row.expiresAt);
        newRows.push({
          ...row,
          createdAt: new Date(row.createdAt),
          paidAt: row.paidAt ? new Date(row.paidAt) : undefined,
          refundedAt: row.refundedAt ? new Date(row.refundedAt) : undefined,
          refunds: row.refunds?.map((refund) => ({
            ...refund,
            refundedAt: new Date(refund.refundedAt),
          })),
          claimableReclaimAt: row.claimableReclaimAt ? new Date(row.claimableReclaimAt) : undefined,
          claimableReclaimedAt: row.claimableReclaimedAt
            ? new Date(row.claimableReclaimedAt)
            : undefined,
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

      await invoiceService.importInvoices(newRows.map((row) => ({
        ...row,
        payments: [],
        receivedAmount: '0',
      })));
    } catch (error: any) {
      // 22P02: an id the store cannot hold (Postgres ids are UUIDs).
      // 23505: a memo or hash claimed by a concurrent write.
      if (error?.code === '22P02') {
        return res.status(400).json({ success: false, code: 'INVALID_BACKUP', error: 'Invalid invoice backup' });
      }
      if (error?.code === '23505' || /memo already exists/i.test(String(error?.message))) {
        return res.status(400).json({ success: false, error: 'Backup contains a memo or hash already in use' });
      }
      logger.error('Invoice import failed', { err: error });
      return res.status(500).json({ success: false, error: 'Failed to import invoices' });
    }
    res.json({ success: true, data: { imported: newRows.length, skippedIds } });
  });

  // Registered before `/api/invoices/:id`: Express matches in registration
  // order, so with `:id` first this route was shadowed and every request for
  // it returned "Invoice not found".
  // Get stats (scoped to seller)
  registerRoute(app, defs.invoices.getInvoiceStats, sellerOnly, async (req: Request, res: Response) => {
    try {
      // Stats count a past-due PENDING invoice as expired by themselves.
      const stats = await invoiceService.getInvoiceStats(req.sellerAccount!);

      res.json({
        success: true,
        data: stats,
      });
    } catch (error: any) {
      logger.error('Get stats error', { err: error });
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to get statistics',
      });
    }
  });

  registerRoute(app, defs.unmatchedPayments.listUnmatchedPayments, sellerOnly, async (req: Request, res: Response) => {
    try {
      const limit = Number(req.query.limit) || 50;
      const offset = Number(req.query.offset) || 0;
      const invoiceId = typeof req.query.invoiceId === 'string' ? req.query.invoiceId : undefined;
      const [page, counts] = await Promise.all([
        invoiceService.listUnmatchedPayments(req.sellerAccount!, limit + 1, offset, invoiceId),
        invoiceService.countUnmatchedPayments(req.sellerAccount!, invoiceId),
      ]);
      const entries = page.slice(0, limit);
      res.json({ success: true, data: { items: entries.map((entry) => ({
        ...entry, createdAt: new Date(entry.createdAt).toISOString(), ...(entry.resolvedAt ? { resolvedAt: new Date(entry.resolvedAt).toISOString() } : {}),
      })), total: counts.total, openCount: counts.open, limit, offset, ...(page.length > limit ? { nextOffset: offset + limit } : {}) } });
    } catch (error) {
      logger.error('List unmatched payments failed', { err: error });
      res.status(500).json({ success: false, code: 'UNMATCHED_PAYMENTS_UNAVAILABLE', error: 'Could not load unmatched payments' });
    }
  });
  registerRoute(app, defs.unmatchedPayments.resolveUnmatchedPayment, sellerOnly, async (req: Request, res: Response) => {
    try {
    const seller = req.sellerAccount!;
    const entry = await invoiceService.getUnmatchedPayment(req.params.id, seller);
    if (!entry) return res.status(404).json({ success: false, code: 'UNMATCHED_PAYMENT_NOT_FOUND', error: 'Unmatched payment not found' });
    if (entry.status !== 'open') return res.status(409).json({ success: false, code: 'UNMATCHED_PAYMENT_RESOLVED', error: 'Unmatched payment is already resolved' });
    const { action, refundTxHash, note } = req.body;
    if (action === 'dismiss') {
      if (!note?.trim()) return res.status(400).json({ success: false, code: 'RESOLUTION_NOTE_REQUIRED', error: 'A note is required to dismiss this payment' });
      const resolved = await invoiceService.resolveUnmatchedPayment(entry.id, seller, { status: 'dismissed', note: note.trim() });
      return resolved ? res.json({ success: true, data: { ...resolved, createdAt: new Date(resolved.createdAt).toISOString(), resolvedAt: new Date(resolved.resolvedAt!).toISOString() } }) : res.status(409).json({ success: false, code: 'UNMATCHED_PAYMENT_RESOLVED', error: 'Unmatched payment is already resolved' });
    }
    if (!refundTxHash) return res.status(400).json({ success: false, code: 'REFUND_HASH_REQUIRED', error: 'refundTxHash is required to resolve as refunded' });
    if (await invoiceService.getInvoiceByTxHash(refundTxHash)) return res.status(409).json({ success: false, code: 'TX_HASH_ALREADY_USED', error: 'Refund transaction hash has already been used' });
    try {
      const { transaction, operations } = await stellarService.getTransaction(refundTxHash);
      if (!transaction.successful) throw new Error('Refund transaction failed');
      const payment = invoicePaymentOperation(operations) as any;
      if (!payment || (payment.source_account ?? payment.from) !== seller || payment.to !== entry.payerPublicKey ||
        !paymentAssetMatchesInvoice({ paymentAsset: payment.asset_type === 'native' ? 'XLM' : payment.asset_code, invoiceAssetCode: entry.assetCode, paymentAssetIssuer: payment.asset_issuer, invoiceAssetIssuer: entry.assetIssuer, paymentIsNative: payment.asset_type === 'native' }) ||
        compareDecimals(payment.amount, entry.amount) < 0) throw new Error('Refund transaction does not return the recorded amount and asset to the payer');
      const resolved = await invoiceService.resolveUnmatchedPayment(entry.id, seller, { status: 'refunded', refundTxHash, note: note?.trim() });
      if (!resolved) return res.status(409).json({ success: false, code: 'UNMATCHED_PAYMENT_RESOLVED', error: 'Unmatched payment is already resolved' });
      return res.json({ success: true, data: { ...resolved, createdAt: new Date(resolved.createdAt).toISOString(), resolvedAt: new Date(resolved.resolvedAt!).toISOString() } });
    } catch (error: any) {
      return res.status(400).json({ success: false, code: 'INVALID_REFUND', error: error.message || 'Refund transaction could not be verified' });
    }
    } catch (error) {
      logger.error('Resolve unmatched payment failed', { err: error });
      return res.status(500).json({ success: false, code: 'UNMATCHED_PAYMENT_RESOLUTION_FAILED', error: 'Could not resolve unmatched payment' });
    }
  });
  registerRoute(app, defs.unmatchedPayments.applyUnmatchedPayment, sellerOnly, async (req: Request, res: Response) => {
    try {
    const seller = req.sellerAccount!;
    const entry = await invoiceService.getUnmatchedPayment(req.params.id, seller);
    if (!entry || !entry.invoiceId) return res.status(404).json({ success: false, code: 'UNMATCHED_PAYMENT_NOT_FOUND', error: 'Unmatched payment is not linked to an invoice' });
    if (entry.status !== 'open' || entry.reason !== 'late') return res.status(409).json({ success: false, code: 'UNMATCHED_PAYMENT_NOT_APPLICABLE', error: 'Only an open late payment can be applied' });
    const invoice = await invoiceService.getInvoiceById(entry.invoiceId);
    if (!invoice || invoice.sellerPublicKey !== seller) return res.status(404).json({ success: false, code: 'INVOICE_NOT_FOUND', error: 'Invoice not found' });
    if (invoice.status !== 'EXPIRED' && invoice.status !== 'PENDING') return res.status(409).json({ success: false, code: 'INVOICE_NOT_APPLICABLE', error: 'Invoice is no longer available for this payment' });
    const applied = await invoiceService.applyUnmatchedPayment(entry.id, seller);
    if (!applied) return res.status(409).json({ success: false, code: 'PAYMENT_APPLY_RACE', error: 'Payment or invoice changed before apply completed' });
    res.json({ success: true, data: { unmatchedPayment: applied.unmatchedPayment, invoice: mapInvoiceDTO(applied.invoice) } });
    } catch (error) {
      logger.error('Apply unmatched payment failed', { err: error });
      return res.status(500).json({ success: false, code: 'UNMATCHED_PAYMENT_APPLY_FAILED', error: 'Could not apply unmatched payment' });
    }
  });

  // Register static export routes before `/api/invoices/:id` so their paths are
  // not treated as invoice IDs.
  registerRoute(app, defs.invoices.exportInvoices, sellerOnly, async (req: Request, res: Response) => {
    try {
      const seller = req.sellerAccount!;
      const includeCustomerEmail = req.query.includeCustomerEmail;
      if (
        includeCustomerEmail !== undefined &&
        (typeof includeCustomerEmail !== 'string' ||
          (includeCustomerEmail !== 'true' && includeCustomerEmail !== 'false'))
      ) {
        return res.status(400).json({
          success: false,
          error: 'includeCustomerEmail must be true or false',
        });
      }

      const { invoices } = await invoiceService.getInvoicesBySeller(
        seller,
        undefined,
        MAX_PAGE_LIMIT,
      );
      const backup = createInvoiceBackup(
        invoices,
        seller,
        includeCustomerEmail === 'true',
      );

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="quittance-invoices.json"');
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).send(JSON.stringify(backup));
    } catch (error: any) {
      logger.error('Invoice JSON export error', { err: error });
      return res.status(500).json({
        success: false,
        error: error.message || 'Failed to export invoice backup',
      });
    }
  });
  // Map transaction hashes to the session seller's own invoices in one call
  // (#1270); hashes belonging to another seller return nothing.
  const MAX_LOOKUP_HASHES = 100;
  registerRoute(app, defs.invoices.lookupInvoices, sellerOnly, async (req: Request, res: Response) => {
    const { txHashes } = req.body ?? {};
    const seller = req.sellerAccount!;
    if (!Array.isArray(txHashes) || txHashes.length === 0) {
      return res.status(400).json({ success: false, error: 'txHashes must be a non-empty array' });
    }
    if (txHashes.length > MAX_LOOKUP_HASHES) {
      return res.status(400).json({
        success: false,
        error: `txHashes is limited to ${MAX_LOOKUP_HASHES} hashes per request`,
      });
    }
    try {
      const data: Record<string, { invoiceId: string; invoiceNumber: string }> = {};
      for (const hash of new Set(txHashes)) {
        if (typeof hash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hash)) continue;
        const invoice = (await invoiceService.getInvoiceByTxHash(hash))
          ?? (await invoiceService.getInvoiceByTxHash(hash.toLowerCase()));
        if (!invoice) continue;
        if (!invoiceBelongsToSeller(invoice, seller)) continue;
        const dto = mapInvoiceDTO(invoice as any, { includePrivateContacts: false });
        data[hash] = {
          invoiceId: invoice.id,
          invoiceNumber: (dto as any).invoiceNumber?.trim() || invoice.id,
        };
      }
      return res.json({ success: true, data });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: 'Failed to look up invoices' });
    }
  });

  registerRoute(app, defs.invoices.exportInvoicesCsv, sellerOnly, handleInvoiceCsvExport);
  registerRoute(app, defs.invoices.exportInvoicesCsvAlias, sellerOnly, handleInvoiceCsvExport);

  // Server-sponsored network fee for an opted-in invoice payment (#1241).
  // The route answers 404, as if absent, without a sponsor key and a database.
  registerRoute(app, defs.invoices.sponsorFee, invoiceVerifyRateLimit(), async (req: Request, res: Response) => {
    if (!feeSponsorshipConfigured()) {
      return res.status(404).json({ success: false, code: 'NOT_FOUND', error: 'Not found' });
    }
    try {
      const { innerTransactionXdr, payerAddress } = req.body as { innerTransactionXdr: string; payerAddress: string };
      const invoice = await invoiceService.expireIfDue(await invoiceService.getInvoiceById(req.params.id));
      if (!invoice) {
        return res.status(404).json({ success: false, code: 'INVOICE_NOT_FOUND', error: 'Invoice not found' });
      }
      const settleable = assertInvoiceSettleable(invoice);
      if (!settleable.ok) {
        return res.status(409).json({
          success: false,
          code: settleable.code,
          error: VerifyErrorMessages[settleable.code],
        });
      }
      const data = await feeSponsorService.sponsor(invoice, innerTransactionXdr, payerAddress);
      return res.json({ success: true, data });
    } catch (error) {
      if (error instanceof FeeSponsorError && error.status !== 503) {
        return res.status(error.status).json({ success: false, code: 'FEE_SPONSORSHIP_REJECTED', error: error.message });
      }
      logger.warn('Fee sponsorship failed', { requestId: req.requestId, invoiceId: req.params.id, ...errorFields(error) });
      return res.status(503).json({
        success: false,
        code: 'FEE_SPONSORSHIP_UNAVAILABLE',
        error: 'Fee sponsorship is temporarily unavailable.',
      });
    }
  });

  // Get invoice by ID
  registerRoute(app, defs.invoices.getInvoice, anonymousReadRateLimit(), sellerIfPresent, async (req: Request, res: Response) => {
    try {
      // Only this invoice is expired on read (if it is past due), so a lookup
      // one second after expiry cannot report a stale PENDING while waiting
      // for the timer; the expiry is also published to its event stream.
      const { id } = req.params;
      const invoice = await invoiceService.expireIfDue(await invoiceService.getInvoiceById(id));

      if (!invoice) {
        return res.status(404).json({
          success: false,
          code: 'INVOICE_NOT_FOUND',
          error: 'Invoice not found',
        });
      }

      // Owner-only fields need the owner's session; anyone else gets the
      // public view the pay page shows.
      const isSeller = invoiceBelongsToSeller(invoice, req.sellerAccount);
      // Older invoices without a stored seller name show the profile's name.
      const profile = !invoice.sellerName
        ? await readSellerProfile(STELLAR_NETWORK, invoice.sellerPublicKey).catch(() => undefined)
        : undefined;
      const shown = profile?.displayName ? { ...invoice, sellerName: profile.displayName } : invoice;

      // The email delivery summary is seller-only, like the contact fields.
      const emailDelivery = isSeller
        ? (await getEmailOutbox().summaries([invoice.id]).catch(() => new Map())).get(invoice.id)
        : undefined;
      res.json({
        success: true,
        data: {
          ...toInvoiceDTO(shown, { includePrivateContacts: isSeller }),
          ...(emailDelivery ? { emailDelivery } : {}),
        },
      });
    } catch (error: any) {
      logger.error('Get invoice error', { err: error });
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to get invoice',
      });
    }
  });

  // List the session seller's invoices
  registerRoute(app, defs.invoices.listInvoices, sellerOnly, async (req: Request, res: Response) => {
    try {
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
        'REFUNDED',
        'PARTIALLY_REFUNDED',
        'EXPIRED',
        'CANCELLED',
        'UNCOLLECTIBLE',
      ]);
      if (
        status !== undefined &&
        (typeof status !== 'string' ||
          !validStatuses.has(status.toUpperCase()))
      ) {
        return res.status(400).json({
          success: false,
          error: 'status must be PENDING, PAID, REFUNDED, PARTIALLY_REFUNDED, EXPIRED, CANCELLED, or UNCOLLECTIBLE',
        });
      }
      if (
        assetCode !== undefined &&
        (typeof assetCode !== 'string' || assetCode.trim().length === 0)
      ) {
        return res.status(400).json({
          success: false,
          error: 'assetCode must be a non-empty string',
        });
      }

      const parseDateFilter = (
        value: string | string[] | undefined,
        endOfDay = false
      ): Date | undefined => {
        if (value === undefined) return undefined;
        if (typeof value !== 'string' || value.length === 0) {
          throw new Error('Date filters must be valid date strings');
        }

        const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
        // Timestamps need an explicit timezone; otherwise Date uses the server's.
        if (!dateOnly && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
          throw new Error('Date filters must be valid date strings');
        }

        const date = new Date(dateOnly ? `${value}T00:00:00.000Z` : value);
        if (Number.isNaN(date.getTime())) {
          throw new Error('Date filters must be valid date strings');
        }

        if (dateOnly) {
          if (date.toISOString().slice(0, 10) !== value) {
            throw new Error('Date filters must be valid date strings');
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
        return res.status(400).json({
          success: false,
          error: 'createdFrom must be on or before createdTo',
        });
      }

      if (cursor !== undefined && typeof cursor !== 'string') {
        return res.status(400).json({
          success: false,
          error: 'cursor must be a single string value',
        });
      }

      if (search !== undefined && typeof search !== 'string') {
        return res.status(400).json({
          success: false,
          error: 'search must be a single string value',
        });
      }

      const searchQuery = typeof search === 'string' ? search.trim() : '';
      if (searchQuery.length === 1) {
        return res.status(400).json({
          success: false,
          error: 'search must be at least 2 characters',
        });
      }

      // Reuse the shared parser so a limit above 100 is clamped, not honoured.
      const { limit } = parsePaginationQuery(req.query);

      const result = await invoiceService.getInvoicesBySeller(
        req.sellerAccount!,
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
        .summaries(result.invoices.map((invoice) => invoice.id))
        .catch(() => new Map());
      res.json({
        success: true,
        data: result.invoices.map((invoice) => ({
          ...toInvoiceDTO(invoice, { includePrivateContacts: true }),
          emailDelivery: deliveries.get(invoice.id),
        })),
        pagination: {
          limit: result.limit,
          nextCursor: result.nextCursor,
        },
      });
    } catch (error: any) {
      if (error.message === 'Date filters must be valid date strings') {
        return res.status(400).json({
          success: false,
          error: error.message,
        });
      }
      logger.error('Get invoices error', { err: error });
      const statusCode = error?.status === 400 ? 400 : 500;
      res.status(statusCode).json({
        success: false,
        error: error.message || 'Failed to get invoices',
      });
    }
  });

  // Append-only status history. Seller-scoped: the payer's payment page never
  // calls this endpoint and the rows deliberately carry no customer email.
  registerRoute(app, defs.invoices.getInvoiceHistory, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const history = await invoiceService.getStatusHistory(id);
      return res.json({ success: true, data: history.map(toStatusHistoryDTO) });
    } catch (error: any) {
      logger.error('Get status history error', { err: error });
      return res.status(500).json({
        success: false,
        error: error.message || 'Failed to get status history',
      });
    }
  });

  // Record a partial payment as its own history event. `verify` still requires
  // the full amount; this endpoint is the explicit partial-payment transition.
  // It is a seller-only write AND the hash must be a real, confirmed partial
  // payment to this invoice, otherwise anyone could pad the seller's history.
  registerRoute(app, defs.invoices.recordPartialPayment, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { txHash } = req.body ?? {};
      const invoice = res.locals.invoice as Invoice;
      if (invoice.status !== 'PENDING') {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.INVOICE_NOT_PENDING,
          error: VerifyErrorMessages[VerifyErrorCode.INVOICE_NOT_PENDING],
        });
      }
      if (!txHash) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.TX_HASH_REQUIRED,
          error: VerifyErrorMessages[VerifyErrorCode.TX_HASH_REQUIRED],
        });
      }
      if (typeof txHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txHash)) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.INVALID_TX_HASH,
          error: VerifyErrorMessages[VerifyErrorCode.INVALID_TX_HASH],
        });
      }

      // A hash that already settled (or partially paid) another invoice cannot
      // be replayed here to manufacture history.
      const invoiceWithSameHash = await invoiceService.getInvoiceByTxHash(txHash);
      if (invoiceWithSameHash && invoiceWithSameHash.id !== invoice.id) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.TX_HASH_ALREADY_USED,
          error: VerifyErrorMessages[VerifyErrorCode.TX_HASH_ALREADY_USED],
        });
      }

      const settleable = assertInvoiceSettleable(invoice);
      if (!settleable.ok) {
        return res.status(400).json({
          success: false,
          code: settleable.code,
          error: VerifyErrorMessages[settleable.code],
        });
      }

      const txDetails = await stellarService.getTransaction(txHash);
      const transaction = txDetails.transaction;
      const paymentOp = txDetails.operations.find((op: any) => op.type === 'payment');

      if (!paymentOp) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.NO_PAYMENT_OPERATION,
          error: VerifyErrorMessages[VerifyErrorCode.NO_PAYMENT_OPERATION],
        });
      }

      const paymentSource = paymentOp.source_account ?? paymentOp.from;
      if (
        isSelfPayment(transaction.source_account, invoice.sellerPublicKey) ||
        isSelfPayment(paymentSource, invoice.sellerPublicKey)
      ) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.SELF_PAYMENT,
          error: VerifyErrorMessages[VerifyErrorCode.SELF_PAYMENT],
        });
      }

      if (!textMemoMatchesInvoice(transaction.memo, transaction.memo_type ?? 'none', invoice.memo)) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.MEMO_MISMATCH,
          error: VerifyErrorMessages[VerifyErrorCode.MEMO_MISMATCH],
        });
      }

      if (paymentOp.to !== invoice.sellerPublicKey) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.DESTINATION_MISMATCH,
          error: VerifyErrorMessages[VerifyErrorCode.DESTINATION_MISMATCH],
        });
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
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.ASSET_MISMATCH,
          error: VerifyErrorMessages[VerifyErrorCode.ASSET_MISMATCH],
        });
      }

      // Partial means strictly between zero and the invoice total, compared in
      // integer stroops so one stroop is never rounded away.
      let paidStroops: bigint;
      let invoiceStroops: bigint;
      try {
        paidStroops = amountToStroops(paymentOp.amount);
        invoiceStroops = amountToStroops(invoice.amount);
      } catch {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.AMOUNT_MISMATCH,
          error: VerifyErrorMessages[VerifyErrorCode.AMOUNT_MISMATCH],
        });
      }
      if (paidStroops <= 0n || paidStroops >= invoiceStroops) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.AMOUNT_MISMATCH,
          error: 'A partial payment must be more than zero and less than the invoice amount.',
        });
      }

      const updated = await invoiceService.recordPartialPayment(id, txHash);
      return res.json({ success: true, data: toInvoiceDTO(updated) });
    } catch (error: any) {
      logger.error('Record partial payment error', { err: error });
      return res.status(400).json({
        success: false,
        error: error.message || 'Failed to record partial payment',
      });
    }
  });

  // Canonical digest the seller must write on chain. Offered only after payment
  // and only to the owning seller; the server never signs anything.
  registerRoute(app, defs.invoices.getProofDigest, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      const invoice = res.locals.invoice as Invoice;
      if (invoice.status !== 'PAID') {
        return res.status(400).json({
          success: false,
          code: AnchorErrorCode.INVOICE_NOT_PAID,
          error: 'Only a paid invoice can be anchored',
        });
      }

      const dto = toInvoiceDTO(invoice);
      if (!dto.receiptDigest || !dto.receiptFields) {
        return res.status(400).json({
          success: false,
          code: AnchorErrorCode.RECEIPT_DIGEST_UNAVAILABLE,
          error:
            'Receipt digest is unavailable for this invoice (missing ledger, payer, asset issuer, or valid payment hash)',
        });
      }

      return res.json({
        success: true,
        data: {
          invoiceId: invoice.id,
          scheme: dto.receiptDigest.scheme,
          digest: dto.receiptDigest.hex,
          receiptDigest: dto.receiptDigest,
          receiptFields: dto.receiptFields,
          contractId: getAnchorContractId() ?? null,
        },
      });
    } catch (error: any) {
      logger.error('Get proof digest error', { err: error });
      return res.status(500).json({ success: false, error: error.message || 'Failed to compute digest' });
    }
  });

  // Server-rendered proof PDF and signed payer links (issue #1262).
  registerProofPdfRoutes(app, {
    getInvoice: (id) => invoiceService.getInvoiceById(id),
    sellerOnly,
    sellerIfPresent,
  });

  // Validate a proposed digest BEFORE the wallet is asked to sign anything.
  // The frontend calls this with the digest it intends to submit on chain.
  registerRoute(app, defs.invoices.prepareAnchor, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      const { digest, scheme } = req.body ?? {};
      const invoice = res.locals.invoice as Invoice;
      if (scheme !== undefined && scheme !== RECEIPT_DIGEST_SCHEME) {
        return res.status(400).json({
          success: false,
          code: AnchorErrorCode.DIGEST_SCHEME_MISMATCH,
          error: `Unsupported receipt digest scheme: ${scheme}`,
        });
      }
      if (invoice.status !== 'PAID') {
        return res.status(400).json({
          success: false,
          code: AnchorErrorCode.INVOICE_NOT_PAID,
          error: 'Only a paid invoice can be anchored',
        });
      }
      if (invoice.anchoringTxHash || invoice.batchAnchor) {
        return res.status(409).json({
          success: false,
          code: AnchorErrorCode.ALREADY_ANCHORED,
          error: 'Invoice is already anchored',
        });
      }
      if (!canonicalDigestMatches(invoice, digest)) {
        return res.status(400).json({
          success: false,
          code: AnchorErrorCode.DIGEST_MISMATCH,
          error: 'Digest does not match the invoice',
        });
      }

      const dto = toInvoiceDTO(invoice);
      return res.json({
        success: true,
        data: {
          invoiceId: invoice.id,
          scheme: RECEIPT_DIGEST_SCHEME,
          digest: dto.receiptDigest?.hex ?? digest,
          receiptDigest: dto.receiptDigest,
          receiptFields: dto.receiptFields,
          contractId: getAnchorContractId() ?? null,
        },
      });
    } catch (error: any) {
      logger.error('Prepare anchor error', { err: error });
      return res.status(500).json({ success: false, error: error.message || 'Failed to prepare anchor' });
    }
  });

  // Record the hash of the seller-signed transaction that wrote the anchor.
  // Seller-only, and the hash must be a confirmed anchor call for THIS invoice
  // and digest: an unverified hash would let a caller record a fake anchor and
  // permanently block the real one (an invoice anchors at most once).
  registerRoute(app, defs.invoices.anchorInvoice, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { digest, scheme, txHash } = req.body ?? {};
      const invoice = res.locals.invoice as Invoice;
      if (scheme !== undefined && scheme !== RECEIPT_DIGEST_SCHEME) {
        return res.status(400).json({
          success: false,
          code: AnchorErrorCode.DIGEST_SCHEME_MISMATCH,
          error: `Unsupported receipt digest scheme: ${scheme}`,
        });
      }
      if (!txHash || !/^[0-9a-fA-F]{64}$/.test(txHash)) {
        return res.status(400).json({
          success: false,
          code: AnchorErrorCode.INVALID_TX_HASH,
          error: 'Invalid anchoring transaction hash',
        });
      }
      if (!canonicalDigestMatches(invoice, digest)) {
        return res.status(400).json({
          success: false,
          code: AnchorErrorCode.DIGEST_MISMATCH,
          error: 'Digest does not match the invoice',
        });
      }

      const contractId = getAnchorContractId();
      if (!contractId) {
        return res.status(409).json({
          success: false,
          code: 'ANCHOR_CONTRACT_NOT_CONFIGURED',
          error: 'Receipt anchoring contract is not configured',
        });
      }

      let check: Awaited<ReturnType<typeof checkAnchorOnChain>>;
      try {
        check = await checkAnchorOnChain({
          txHash,
          sellerPublicKey: invoice.sellerPublicKey,
          contractId,
          invoiceId: invoice.id,
          digest,
        });
      } catch (error) {
        logger.error('Anchor RPC verification failed', { err: error, invoiceId: invoice.id });
        return res.status(503).json({
          success: false,
          code: 'ANCHOR_RPC_UNAVAILABLE',
          error: 'Could not verify the anchor with Soroban RPC',
        });
      }

      if (!check.ok) {
        if (check.pending) {
          res.setHeader('Retry-After', '5');
          return res.status(202).json({
            success: false,
            code: 'ANCHOR_TX_NOT_FINAL',
            error: 'Anchoring transaction is not final yet; retry verification shortly',
            retryAfterSeconds: 5,
          });
        }
        return res.status(400).json({
          success: false,
          code: check.reason,
          error: `Anchor verification failed: ${check.reason}`,
          reason: check.reason,
        });
      }

      const updated = await invoiceService.anchorProof(id, digest, txHash);
      return res.json({ success: true, data: toInvoiceDTO(updated) });
    } catch (error: any) {
      if (error instanceof AnchorError) {
        const status =
          error.code === AnchorErrorCode.ALREADY_ANCHORED
            ? 409
            : error.code === AnchorErrorCode.INVOICE_NOT_FOUND
              ? 404
              : 400;
        return res.status(status).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      logger.error('Anchor proof error', { err: error });
      return res.status(500).json({ success: false, error: error.message || 'Failed to anchor proof' });
    }
  });

  registerRoute(
    app,
    defs.invoices.verifyAnchor,
    sellerOnly,
    ownedInvoice,
    async (req: Request, res: Response) => {
      const invoice = res.locals.invoice as Invoice;
      const txHash = invoice.anchoringTxHash;
      if (!txHash) {
        return res.status(404).json({
          success: false,
          code: 'ANCHOR_NOT_RECORDED',
          error: 'Invoice has no recorded anchor',
        });
      }

      const contractId = getAnchorContractId();
      if (!contractId) {
        return res.status(409).json({
          success: false,
          code: 'ANCHOR_CONTRACT_NOT_CONFIGURED',
          error: 'Receipt anchoring contract is not configured',
        });
      }

      try {
        const check = await checkAnchorOnChain({
          txHash,
          sellerPublicKey: invoice.sellerPublicKey,
          contractId,
          invoiceId: invoice.id,
          digest: computeCanonicalDigest(invoice),
        });
        if (!check.ok && check.pending) {
          res.setHeader('Retry-After', '5');
          return res.status(202).json({
            success: false,
            code: 'ANCHOR_TX_NOT_FINAL',
            error: 'Anchoring transaction is not final yet; retry verification shortly',
            retryAfterSeconds: 5,
          });
        }
        return res.json({
          success: true,
          data: { verified: check.ok, txHash, ...(check.ok ? {} : { reason: check.reason }) },
        });
      } catch (error) {
        logger.error('Recorded anchor verification failed', { err: error, invoiceId: invoice.id });
        return res.status(503).json({
          success: false,
          code: 'ANCHOR_RPC_UNAVAILABLE',
          error: 'Could not verify the anchor with Soroban RPC',
        });
      }
    },
  );

  async function checkBatchAnchorOnChain(input: {
    txHash: string;
    sellerPublicKey: string;
    contractId: string;
    root: string;
    leafCount: number;
  }): Promise<{ ok: true } | { ok: false; reason: string; pending?: boolean }> {
    const rpc = new SorobanRpcClient();
    const transaction = await rpc.getTransaction(input.txHash);
    if (transaction.status === 'FAILED') return { ok: false, reason: 'TX_FAILED' };
    if (transaction.status === 'SUCCESS') {
      const check = verifyBatchAnchorTransaction({
        ...input,
        status: transaction.status,
        envelopeXdr: transaction.envelopeXdr,
      });
      if (!check.ok) return check;
    }
    const stored = await rpc.getBatchAnchor(input.contractId, input.sellerPublicKey, input.root);
    if (stored && stored.root.toLowerCase() === input.root.toLowerCase() && stored.leafCount === input.leafCount) {
      return { ok: true };
    }
    if (transaction.status === 'NOT_FOUND') return { ok: false, reason: 'TX_NOT_FINAL', pending: true };
    return {
      ok: false,
      reason: stored === null ? 'ANCHOR_STATE_MISSING' : stored.root.toLowerCase() !== input.root.toLowerCase() ? 'WRONG_ROOT' : 'WRONG_LEAF_COUNT',
    };
  }

  registerRoute(app, defs.invoices.getAnchorProof, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      const proof = await getBatchAnchorProof(req.sellerAccount!, req.params.id);
      if (!proof) {
        return res.status(404).json({
          success: false,
          code: AnchorErrorCode.NOT_BATCH_ANCHORED,
          error: 'Invoice is not batch anchored',
        });
      }
      return res.json({
        success: true,
        data: {
          invoiceId: proof.invoice.id,
          digest: proof.digest,
          root: proof.batchAnchor.root,
          txHash: proof.batchAnchor.txHash,
          leafIndex: proof.batchAnchor.leafIndex,
          leafCount: proof.batchAnchor.leafCount,
          proof: proof.batchAnchor.proof,
          contractId: getAnchorContractId() ?? null,
        },
      });
    } catch (error: any) {
      logger.error('Get batch anchor proof error', { err: error });
      return res.status(500).json({ success: false, error: error.message || 'Failed to get anchor proof' });
    }
  });

  function batchErrorStatus(code: AnchorErrorCode): number {
    if (code === AnchorErrorCode.INVOICE_NOT_FOUND || code === AnchorErrorCode.NOT_BATCH_ANCHORED) return 404;
    if (code === AnchorErrorCode.ALREADY_ANCHORED) return 409;
    return 400;
  }

  registerRoute(app, defs.invoices.prepareBatchAnchor, sellerOnly, async (req: Request, res: Response) => {
    try {
      const plan = await planBatchAnchor(req.sellerAccount!, req.body?.invoiceIds);
      return res.json({
        success: true,
        data: {
          seller: plan.seller,
          root: plan.root,
          leafCount: plan.leafCount,
          leaves: plan.leaves,
          contractId: getAnchorContractId() ?? null,
        },
      });
    } catch (error: any) {
      if (error instanceof AnchorError) {
        return res.status(batchErrorStatus(error.code)).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      logger.error('Prepare batch anchor error', { err: error });
      return res.status(500).json({ success: false, error: error.message || 'Failed to prepare batch' });
    }
  });

  registerRoute(app, defs.invoices.anchorBatch, sellerOnly, async (req: Request, res: Response) => {
    try {
      const { invoiceIds, txHash } = req.body ?? {};
      if (typeof txHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txHash)) {
        return res.status(400).json({
          success: false,
          code: AnchorErrorCode.INVALID_TX_HASH,
          error: 'Invalid batch anchoring transaction hash',
        });
      }
      const contractId = getAnchorContractId();
      if (!contractId) {
        return res.status(409).json({
          success: false,
          code: 'ANCHOR_CONTRACT_NOT_CONFIGURED',
          error: 'Receipt anchoring contract is not configured',
        });
      }

      const plan = await planBatchAnchor(req.sellerAccount!, invoiceIds, txHash);

      let check: Awaited<ReturnType<typeof checkBatchAnchorOnChain>>;
      try {
        check = await checkBatchAnchorOnChain({
          txHash,
          sellerPublicKey: req.sellerAccount!,
          contractId,
          root: plan.root,
          leafCount: plan.leafCount,
        });
      } catch (error) {
        logger.error('Batch anchor RPC verification failed', { err: error });
        return res.status(503).json({
          success: false,
          code: 'ANCHOR_RPC_UNAVAILABLE',
          error: 'Could not verify the batch anchor with Soroban RPC',
        });
      }

      if (!check.ok) {
        if (check.pending) {
          res.setHeader('Retry-After', '5');
          return res.status(202).json({
            success: false,
            code: 'ANCHOR_TX_NOT_FINAL',
            error: 'Batch anchoring transaction is not final yet; retry verification shortly',
            retryAfterSeconds: 5,
          });
        }
        return res.status(400).json({
          success: false,
          code: check.reason,
          error: `Batch anchor verification failed: ${check.reason}`,
          reason: check.reason,
        });
      }

      const updated = await recordBatchAnchor(plan, txHash);
      return res.json({
        success: true,
        data: {
          root: plan.root,
          leafCount: plan.leafCount,
          txHash,
          invoices: updated.map((invoice) => toInvoiceDTO(invoice)),
        },
      });
    } catch (error: any) {
      if (error instanceof AnchorError) {
        return res.status(batchErrorStatus(error.code)).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      logger.error('Anchor batch error', { err: error });
      return res.status(500).json({ success: false, error: error.message || 'Failed to anchor batch' });
    }
  });

  registerRoute(app, defs.invoices.restoreAnchor, sellerOnly, ownedInvoice, anchorRestoreRateLimit(), async (req: Request, res: Response) => {
    try {
      const invoice = res.locals.invoice as Invoice;
      const result = await ttlKeeper.restoreInvoiceAnchor(invoice);
      return res.json({ success: true, data: result });
    } catch (error: any) {
      if (error instanceof TtlKeeperError) {
        return res.status(error.status).json({
          success: false,
          code: error.code,
          error: error.message,
        });
      }
      logger.error('Restore anchor error', {
        requestId: req.requestId,
        invoiceId: req.params.id,
        ...errorFields(error),
      });
      return res.status(500).json({
        success: false,
        code: 'ANCHOR_RESTORE_FAILED',
        error: 'Failed to restore archived anchor',
      });
    }
  });

  // Recurring subscriptions: seller-scoped list of subscriptions and their
  // indexed charge history (each charge is a paid invoice linked to the sub).
  // Seller settings and invoice defaults (issue #1269), for the session seller.
  registerRoute(app, defs.seller.getSellerProfile, sellerOnly, getSellerProfileHandler);
  registerRoute(app, defs.seller.updateSellerProfile, sellerOnly, putSellerProfileHandler);

  registerRoute(app, defs.recurring.listRecurringSubscriptions, sellerOnly, async (req: Request, res: Response) => {
    try {
      const data = await recurringIndexingService.listSellerSubscriptions(req.sellerAccount!);
      return res.json({ success: true, data });
    } catch (error: any) {
      logger.error('List recurring subscriptions error', errorFields(error));
      return res.status(500).json({
        success: false,
        error: 'Failed to list recurring subscriptions',
      });
    }
  });

  // Pull recurring charge events from Soroban RPC and index them into invoices.
  // Operator-only: the caller must present RECURRING_SYNC_TOKEN, and events are
  // read only from the configured RECURRING_CONTRACT_ID. The seller and payer of
  // each charge come from that contract's own event, which the seller authorized
  // on-chain when proposing the subscription.
  const MAX_RECURRING_SYNC_LIMIT = 200;
  function hasRecurringSyncToken(req: Request): boolean {
    const expected = process.env.RECURRING_SYNC_TOKEN?.trim();
    if (!expected) return false;
    const given = (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
    const a = createHash('sha256').update(expected).digest();
    const b = createHash('sha256').update(given).digest();
    return given.length > 0 && timingSafeEqual(a, b);
  }

  registerRoute(app, defs.recurring.syncRecurringCharges, async (req: Request, res: Response) => {
    try {
      if (!hasRecurringSyncToken(req)) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      const contractId = process.env.RECURRING_CONTRACT_ID?.trim();
      if (!contractId) {
        return res.status(503).json({ success: false, error: 'RECURRING_CONTRACT_ID is not configured' });
      }
      const { startLedger, limit } = req.body ?? {};
      if (!Number.isInteger(startLedger) || startLedger < 1) {
        return res.status(400).json({ success: false, error: 'startLedger must be a positive integer' });
      }
      const pageLimit = limit === undefined ? 100 : limit;
      if (!Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > MAX_RECURRING_SYNC_LIMIT) {
        return res.status(400).json({
          success: false,
          error: `limit must be an integer from 1 to ${MAX_RECURRING_SYNC_LIMIT}`,
        });
      }
      const rpc = new SorobanRpcClient();
      const service = new RecurringIndexingService(rpc);
      const result = await service.syncFromRpc({ contractId, startLedger, limit: pageLimit });
      return res.json({ success: true, data: result });
    } catch (error: any) {
      logger.error('Sync recurring charges error', errorFields(error));
      return res.status(500).json({
        success: false,
        error: 'Failed to sync recurring charges',
      });
    }
  });

  // Get payment info
  registerRoute(app, defs.invoices.getPaymentInfo, anonymousReadRateLimit(), async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const invoice = await invoiceService.getInvoiceById(id);

      if (!invoice) {
        return res.status(404).json({
          success: false,
          code: 'INVOICE_NOT_FOUND',
          error: 'Invoice not found',
        });
      }

      const paymentUrl = `${FRONTEND_URL}/pay/${invoice.id}`;
      const paymentDestination = invoice.sellerMuxedAddress ?? invoice.sellerPublicKey;
      const payableAmount = payableInvoiceAmount(invoice);
      const { stellarPaymentUri, stellarTxUri } = buildInvoiceSep7Requests(invoice);
      const qrCodeDataUrl = await generatePaymentQR(paymentUrl);
      const stellarQrCode = await generateStellarPaymentQR(
        paymentDestination,
        payableAmount,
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
          stellarTxUri,
          invoice: toInvoiceDTO(invoice),
        },
      });
    } catch (error: any) {
      logger.error('Get payment info error', { err: error });
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to get payment info',
      });
    }
  });

  // Duplicate an invoice (owner only). The new invoice is always pending and unpaid.
  registerRoute(app, defs.invoices.duplicateInvoice, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { copyCustomerEmail = false } = req.body ?? {};

      if (typeof copyCustomerEmail !== 'boolean') {
        return res.status(400).json({
          success: false,
          code: 'INVALID_COPY_CUSTOMER_EMAIL',
          error: 'copyCustomerEmail must be a boolean',
        });
      }

      const invoice = await invoiceService.duplicateInvoice(id, req.sellerAccount!, copyCustomerEmail);
      const paymentUrl = `${FRONTEND_URL}/pay/${invoice.id}`;
      const { stellarPaymentUri, stellarTxUri } = buildInvoiceSep7Requests(invoice);

      res.status(201).json({
        success: true,
        data: {
          invoice: toInvoiceDTO(invoice, { includePrivateContacts: true }),
          paymentUrl,
          stellarPaymentUri,
          stellarTxUri,
        },
      });
    } catch (error: any) {
      const status = typeof error.status === 'number' ? error.status : 400;
      res.status(status).json({
        success: false,
        code: error.code,
        error: error.message || 'Failed to duplicate invoice',
      });
    }
  });

  // Edit a pending invoice description (owner only). The seller comes from
  // the session; a sellerPublicKey in the body is ignored.
  registerRoute(app, defs.invoices.updateInvoice, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      await runExpirySweep(invoiceService);

      const { id } = req.params;
      const { description } = req.body ?? {};
      const invoice = await invoiceService.updateDescription(id, req.sellerAccount!, description);

      res.json({
        success: true,
        data: toInvoiceDTO(invoice, { includePrivateContacts: true }),
      });
    } catch (error: any) {
      logger.error('Update invoice error', { err: error });
      const status = typeof error.status === 'number' ? error.status : 400;
      res.status(status).json({
        success: false,
        code: error.code,
        error: error.message || 'Failed to update invoice',
      });
    }
  });

  // Cancel invoice
  registerRoute(app, defs.invoices.cancelInvoice, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      await runExpirySweep(invoiceService);

      const { id } = req.params;
      const invoice = await invoiceService.cancelInvoice(id, req.sellerAccount!);

      res.json({
        success: true,
        data: toInvoiceDTO(invoice),
      });
    } catch (error: any) {
      logger.error('Cancel invoice error', { err: error });
      const status = typeof error.status === 'number' ? error.status : 400;
      res.status(status).json({
        success: false,
        code: error.code,
        error: error.message || 'Failed to cancel invoice',
      });
    }
  });

  // Mark an invoice uncollectible (owning seller only; idempotent).
  registerRoute(app, defs.invoices.markUncollectible, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const invoice = await invoiceService.markUncollectible(id, req.sellerAccount!);
      res.json({ success: true, data: toInvoiceDTO(invoice) });
    } catch (error: any) {
      const status = typeof error.status === 'number' ? error.status : 400;
      res.status(status).json({ success: false, code: error.code, error: error.message || 'Failed to mark invoice uncollectible' });
    }
  });

  // Send invoice via email (SMTP). Email is delivery only, not a login.
  // Queues the email (issue #1261): the response never waits on SMTP. 202
  // carries the message id; repeating the request returns the same message.
  registerRoute(app, defs.invoices.sendInvoice, sellerOnly, ownedInvoice, emailSendRateLimit(), async (req: Request, res: Response) => {
    try {
      const { template, resend } = req.body ?? {};
      const invoice = res.locals.invoice as Invoice;

      if (
        template !== undefined &&
        (typeof template !== 'string' ||
          !(['invoice_issued', 'payment_reminder', 'receipt'] as string[]).includes(template))
      ) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_TEMPLATE',
          error: 'template must be invoice_issued, payment_reminder or receipt',
        });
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
    } catch (error: any) {
      if (error instanceof EmailOutboxError) {
        return res.status(error.status).json({ success: false, code: error.code, error: error.message });
      }
      logger.error('Send invoice error', { err: error });
      res.status(500).json({
        success: false,
        error: 'Failed to queue invoice email',
      });
    }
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
      logger.error('Unsubscribe failed', errorFields(error));
      return res.status(500).type('html').send(page('Something went wrong', 'Please try the link again later.'));
    }
  }
  app.get('/api/email/unsubscribe', handleUnsubscribe);
  app.post('/api/email/unsubscribe', handleUnsubscribe);

  // Seller email preferences: receipt to the customer and notice to the seller
  // when an invoice is paid. For the session seller only.
  app.get('/api/email/preferences', sellerOnly, async (req: Request, res: Response) => {
    try {
      const preferences = await getEmailOutbox().getPreferences(req.sellerAccount!);
      res.json({ success: true, data: { ...preferences, smtpConfigured: getEmailOutbox().isConfigured() } });
    } catch (error) {
      logger.error('Get email preferences failed', errorFields(error));
      res.status(500).json({ success: false, error: 'Failed to load email preferences' });
    }
  });

  app.put('/api/email/preferences', sellerOnly, async (req: Request, res: Response) => {
    const { receiptOnPaid, notifySellerOnPaid } = req.body ?? {};
    if (
      (receiptOnPaid !== undefined && typeof receiptOnPaid !== 'boolean') ||
      (notifySellerOnPaid !== undefined && typeof notifySellerOnPaid !== 'boolean')
    ) {
      return res.status(400).json({ success: false, code: 'INVALID_PREFERENCES', error: 'Preferences must be booleans' });
    }
    try {
      const preferences = await getEmailOutbox().setPreferences(req.sellerAccount!, {
        ...(receiptOnPaid !== undefined ? { receiptOnPaid } : {}),
        ...(notifySellerOnPaid !== undefined ? { notifySellerOnPaid } : {}),
      });
      res.json({ success: true, data: preferences });
    } catch (error) {
      logger.error('Set email preferences failed', errorFields(error));
      res.status(500).json({ success: false, error: 'Failed to save email preferences' });
    }
  });

  // Extend invoice expiry once (owning seller only; pending or expired unpaid)
  registerRoute(app, defs.invoices.extendInvoiceExpiry, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { expiresAt } = req.body ?? {};

      if (!expiresAt) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_EXPIRY',
          error: 'expiresAt is required',
        });
      }

      const invoice = await invoiceService.extendExpiry(id, req.sellerAccount!, expiresAt);

      res.json({
        success: true,
        data: toInvoiceDTO(invoice),
      });
    } catch (error: any) {
      logger.error('Extend invoice expiry error', { err: error });
      const status = typeof error.status === 'number' ? error.status : 400;
      res.status(status).json({
        success: false,
        code: error.code,
        error: error.message || 'Failed to extend invoice expiry',
      });
    }
  });

  registerRoute(app, defs.invoices.confirmEscrowInvoice, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { txHash } = req.body ?? {};
      const invoice = res.locals.invoice as Invoice;
      if (typeof txHash !== 'string' || !verifyTxHashSchema.safeParse(txHash).success) {
        return res.status(400).json({ success: false, code: 'INVALID_TX_HASH', error: 'Invalid escrow create transaction hash' });
      }
      const escrowContractId = configuredEscrowContractId();
      if (!escrowContractId) {
        return res.status(503).json({ success: false, code: 'ESCROW_NOT_CONFIGURED', error: 'ESCROW_CONTRACT_ID is not configured' });
      }
      const expectedToken = configuredEscrowTokenContract(invoice.assetCode);
      if (!expectedToken) {
        return res.status(503).json({
          success: false,
          code: 'ESCROW_NOT_CONFIGURED',
          error: 'No escrow token contract is configured for this asset',
        });
      }
      const inspection = await inspectEscrowCreateTransaction(txHash, {
        invoice,
        seller: req.sellerAccount!,
        contractId: escrowContractId,
        expectedToken,
      });
      if (!inspection.ok || !inspection.event) {
        return res.status(400).json({
          success: false,
          code: 'ESCROW_CREATE_MISMATCH',
          error: inspection.error ?? 'Escrow create event does not match this invoice',
        });
      }
      const storage = await getStorage();
      const event = inspection.event;
      const updated = await storage.updateInvoice(id, {
        settlement: 'escrow',
        escrowContractId,
        tokenContractAddress: expectedToken,
        escrowInvoiceKey: escrowInvoiceKeyFor(invoice),
        ...(invoice.holdSecs !== undefined ? { holdSecs: invoice.holdSecs } : {}),
        ...(event.releaseAfter !== undefined ? { releaseAfter: event.releaseAfter } : {}),
        escrowCreateTxHash: txHash,
      });
      if (!updated) {
        return res.status(404).json({ success: false, code: 'INVOICE_NOT_FOUND', error: 'Invoice not found' });
      }
      return res.json({ success: true, data: toInvoiceDTO(updated) });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: error?.message || 'Could not confirm escrow creation' });
    }
  });

    const MAX_ESCROW_SYNC_LIMIT = 200;
    function hasEscrowSyncToken(req: Request): boolean {
      const expected = getConfig().escrowSyncToken;
      if (!expected) return false;
      const given = (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
      const a = createHash('sha256').update(expected).digest();
      const b = createHash('sha256').update(given).digest();
      return given.length > 0 && timingSafeEqual(a, b);
    }

  registerRoute(app, defs.invoices.syncEscrowEvents, async (req: Request, res: Response) => {
    try {
      if (!hasEscrowSyncToken(req)) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      const contractId = getConfig().escrowContractId;
      if (!contractId) {
        return res.status(503).json({ success: false, error: 'ESCROW_CONTRACT_ID is not configured' });
      }
      const { startLedger, limit } = req.body ?? {};
      if (!Number.isInteger(startLedger) || startLedger < 1) {
        return res.status(400).json({ success: false, error: 'startLedger must be a positive integer' });
      }
      const pageLimit = limit === undefined ? 100 : limit;
      if (!Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > MAX_ESCROW_SYNC_LIMIT) {
        return res.status(400).json({
          success: false,
          error: `limit must be an integer from 1 to ${MAX_ESCROW_SYNC_LIMIT}`,
        });
      }
      const store = await getStorage();
      const service = new EscrowIndexingService(new SorobanRpcClient(), store);
      const result = await service.syncFromRpc({ contractId, startLedger, limit: pageLimit });
      return res.json({ success: true, data: result });
    } catch (error: any) {
      logger.error('Sync escrow events error', errorFields(error));
      return res.status(500).json({
        success: false,
        error: 'Failed to sync escrow events',
      });
    }
  });

  // The routes exist only on configured sponsor deployments. The signed
  // envelope opens a trustline; it does not settle an invoice.
  function sponsorshipFailure(res: Response, error: unknown, unavailable: string) {
    if (error instanceof SponsorshipError && error.status !== 503) {
      return res.status(error.status).json({ success: false, code: 'SPONSORSHIP_REJECTED', error: error.message });
    }
    logger.warn('Trustline sponsorship failed', errorFields(error));
    return res.status(503).json({ success: false, code: 'SPONSORSHIP_UNAVAILABLE', error: unavailable });
  }

  // Without a sponsor seed and a database both routes answer 404, as if absent.
  function sponsorshipAbsent(res: Response) {
    return res.status(404).json({ success: false, code: 'NOT_FOUND', error: 'Not found' });
  }

  {
    registerRoute(app, defs.invoices.sponsorTrustline, invoiceVerifyRateLimit(), async (req: Request, res: Response) => {
      if (!sponsorshipConfigured()) return sponsorshipAbsent(res);
      try {
        const invoice = await invoiceService.getInvoiceById(req.params.id);
        if (!invoice) {
          return res.status(404).json({ success: false, code: 'INVOICE_NOT_FOUND', error: 'Invoice not found' });
        }
        const data = await issueSponsoredTrustline(invoice, req.body.payerAddress);
        return res.json({ success: true, data: { ...data, expiresAt: data.expiresAt.toISOString() } });
      } catch (error) {
        return sponsorshipFailure(res, error, 'Trustline sponsorship is temporarily unavailable.');
      }
    });
    registerRoute(app, defs.invoices.confirmSponsoredTrustline, invoiceVerifyRateLimit(), async (req: Request, res: Response) => {
      if (!sponsorshipConfigured()) return sponsorshipAbsent(res);
      try {
        const data = await confirmSponsoredTrustline(req.params.id, req.body.txHash);
        return res.json({ success: true, data });
      } catch (error) {
        return sponsorshipFailure(res, error, 'Trustline confirmation is temporarily unavailable.');
      }
    });
  }

// SEP-7 wallet callback (issue #1247): a wallet posts the signed `tx`
// envelope here; the backend validates it like a sponsored payment, submits it
// through Horizon and settles the invoice. Idempotent per transaction hash.
registerRoute(app, defs.invoices.sep7Callback, invoiceVerifyRateLimit(), async (req: Request, res: Response) => {
  try {
    await runExpirySweep(invoiceService);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const candidate = [
      body.xdr,
      body.signed_envelope_xdr,
      body.signedXdr,
      body.signedEnvelopeXdr,
    ].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
    if (!candidate) {
      return res.status(400).json({
        success: false,
        code: VerifyErrorCode.INVALID_ENVELOPE,
        error: VerifyErrorMessages[VerifyErrorCode.INVALID_ENVELOPE],
      });
    }
    const result = await processSep7Callback(req.params.invoiceId, candidate.trim());
    return res.json({
      success: true,
      data: toInvoiceDTO(result.invoice),
      message: result.message,
      txHash: result.txHash,
      replayed: result.replayed,
    });
  } catch (error: any) {
    if (error instanceof Sep7CallbackError) {
      return res.status(error.status).json({
        success: false,
        code: error.code,
        error: error.message,
      });
    }
    logger.error('SEP-7 callback error', {
      requestId: req.requestId,
      invoiceId: req.params.invoiceId,
      ...errorFields(error),
    });
    return res.status(500).json({
      success: false,
      code: VerifyErrorCode.TX_SUBMIT_FAILED,
      error: VerifyErrorMessages[VerifyErrorCode.TX_SUBMIT_FAILED],
    });
  }
});


  // Verify payment against Horizon (memo + amount + destination).
  // Per-invoice rate limit is on by default and short-circuits before Horizon.
  registerRoute(app, defs.invoices.verifyPayment, invoiceVerifyRateLimit(), async (req: Request, res: Response) => {
    try {
      await runExpirySweep(invoiceService);

      const { id } = req.params;
      const { txHash } = req.body;

      if (!txHash) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.TX_HASH_REQUIRED,
          error: VerifyErrorMessages[VerifyErrorCode.TX_HASH_REQUIRED],
        });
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
            : reportedNetwork === 'LOCAL' || reportedNetwork === 'Standalone Network ; February 2017'
              ? 'LOCAL' : undefined;
      const configuredKind =
        ['PUBLIC', 'LOCAL'].includes(STELLAR_NETWORK) ? STELLAR_NETWORK : 'TESTNET';
      if (reportedKind && reportedKind !== configuredKind) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.NETWORK_MISMATCH,
          error: VerifyErrorMessages[VerifyErrorCode.NETWORK_MISMATCH],
        });
      }

      const invoice = await invoiceService.getInvoiceById(id);

      if (!invoice) {
        return res.status(404).json({
          success: false,
          code: VerifyErrorCode.INVOICE_NOT_FOUND,
          error: VerifyErrorMessages[VerifyErrorCode.INVOICE_NOT_FOUND],
        });
      }

      if (invoice.status === 'PAID') {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.INVOICE_ALREADY_PAID,
          error: VerifyErrorMessages[VerifyErrorCode.INVOICE_ALREADY_PAID],
        });
      }

      if (invoice.status === 'UNCOLLECTIBLE') {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.INVOICE_NOT_PENDING,
          error: VerifyErrorMessages[VerifyErrorCode.INVOICE_NOT_PENDING],
        });
      }
      const hashValidation = verifyTxHashSchema.safeParse(txHash);
      if (!hashValidation.success) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.INVALID_TX_HASH,
          error: VerifyErrorMessages[VerifyErrorCode.INVALID_TX_HASH],
        });
      }

      if (typeof txHash !== 'string' || !verifyTxHashSchema.safeParse(txHash).success) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.INVALID_TX_HASH,
          error: VerifyErrorMessages[VerifyErrorCode.INVALID_TX_HASH],
        });
      }

      if (invoice.settlement === 'escrow') {
        try {
          const inspection = await inspectEscrowTransaction(txHash, invoice);
          if (!inspection.ok || !inspection.action) {
            return res.status(400).json({
              success: false,
              code: 'ESCROW_FUNDING_MISMATCH',
              error: inspection.error ?? 'Escrow event does not match this invoice',
            });
          }
          const storage = await getStorage();
          let updated;
          let message: string;
          if (inspection.action === 'funded') {
            updated = await storage.updateInvoice(invoice.id, {
              status: 'ESCROWED',
              fundingTxHash: txHash,
              ...(inspection.payer ? { payerPublicKey: inspection.payer } : {}),
            });
            message = 'Escrow funding verified on Soroban';
          } else if (inspection.action === 'released') {
            updated = await storage.updateInvoice(invoice.id, {
              status: 'PAID',
              releaseTxHash: txHash,
              paymentTxHash: invoice.paymentTxHash ?? txHash,
              paidAt: invoice.paidAt ?? new Date(),
              ...(invoice.payerPublicKey || !inspection.payer ? {} : { payerPublicKey: inspection.payer }),
            });
            message = 'Escrow release verified on Soroban';
          } else {
            updated = await storage.updateInvoice(invoice.id, {
              status: 'REFUNDED',
              refundTxHash: txHash,
              refundedAt: invoice.refundedAt ?? new Date(),
            });
            message = 'Escrow refund verified on Soroban';
          }
          if (!updated) {
            return res.status(404).json({
              success: false,
              code: 'INVOICE_NOT_FOUND',
              error: 'Invoice not found',
            });
          }
          return res.json({
            success: true,
            data: toInvoiceDTO(updated),
            message,
          });
        } catch (error: any) {
          return res.status(error?.status === 404 ? 404 : 400).json({
            success: false,
            code: 'ESCROW_VERIFY_FAILED',
            error: error?.message || 'Could not verify escrow transaction',
          });
        }
      }

      // A hash that already settled another invoice cannot settle this one, no
      // matter that the memo and amount match. Checked after the already-paid
      // guard so retrying this invoice is not reported as a reuse, and before
      // Horizon so a known hash never costs a round trip. The response names the
      // problem only: no other invoice (or its customer email) is returned.
      const invoiceWithSameHash = await invoiceService.getInvoiceByTxHash(txHash);
      if (invoiceWithSameHash) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.TX_HASH_ALREADY_USED,
          error: VerifyErrorMessages[VerifyErrorCode.TX_HASH_ALREADY_USED],
        });
      }

      // Expiry is decided before Horizon is contacted: a stale invoice is not
      // settleable no matter what the chain says, and there is no reason to
      // spend a Horizon round trip finding that out.
      const settleable = assertInvoiceSettleable(invoice);
      if (!settleable.ok) {
        return res.status(400).json({
          success: false,
          code: settleable.code,
          error: VerifyErrorMessages[settleable.code],
        });
      }

      let txDetails: { transaction: any; operations: any[] };
      try {
        txDetails = await stellarService.getTransaction(txHash);
      } catch (error: any) {
        const status = error?.response?.status ?? error?.status;
        if (status === 404 || error?.code === 'TX_NOT_FOUND') {
          const submittedAt = Number(req.body?.submittedAt);
          const withinIngestionGrace = Number.isFinite(submittedAt) && submittedAt <= Date.now() && Date.now() - submittedAt <= 30_000;
          if (withinIngestionGrace) {
            return res.setHeader('Retry-After', '2').status(202).json({
              success: false,
              code: VerifyErrorCode.TX_PENDING_INGESTION,
              error: VerifyErrorMessages[VerifyErrorCode.TX_PENDING_INGESTION],
            });
          }
          return res.status(404).json({
            success: false,
            code: VerifyErrorCode.TX_NOT_FOUND,
            error: VerifyErrorMessages[VerifyErrorCode.TX_NOT_FOUND],
          });
        }
        throw error;
      }
      const transaction = txDetails.transaction;

      // Horizon also returns transactions that were included in a ledger but
      // failed. Only `successful === true` counts, and it is checked before any
      // operation, memo or amount comparison. For a fee-bump Horizon reports the
      // inner transaction's result here.
      if (transaction?.successful !== true) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.TX_FAILED,
          error: VerifyErrorMessages[VerifyErrorCode.TX_FAILED],
        });
      }

      // A fee bump is allowed only when it wraps exactly the invoice payment.
      // Reject a nested fee bump and any inner operation that is not a payment
      // before trusting the operation list.
      const isFeeBump = isFeeBumpTransaction(transaction);
      if (
        isFeeBump &&
        (isNestedFeeBump(transaction) || !feeBumpWrapsOnlyPayment(txDetails.operations))
      ) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.INVALID_FEE_BUMP,
          error: VerifyErrorMessages[VerifyErrorCode.INVALID_FEE_BUMP],
        });
      }

      const paymentOp = invoicePaymentOperation(txDetails.operations);

      if (!paymentOp) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.NO_PAYMENT_OPERATION,
          error: VerifyErrorMessages[VerifyErrorCode.NO_PAYMENT_OPERATION],
        });
      }

      // A payment must carry a ledger sequence; otherwise we would store
      // Number(undefined) and mark the invoice paid without a real anchor.
      const ledgerSequence = Number(
        transaction?.ledger_sequence ?? transaction?.ledger_attr ?? transaction?.ledger,
      );
      if (!Number.isFinite(ledgerSequence) || ledgerSequence <= 0) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.MISSING_LEDGER_SEQUENCE,
          error: VerifyErrorMessages[VerifyErrorCode.MISSING_LEDGER_SEQUENCE],
        });
      }

      // The transaction must be bound by the invoice expiry, and must have been
      // included in a ledger no later than it, however early this request came.
      const timeBounds = checkTransactionTimeBounds({
        invoiceExpiresAt: invoice.expiresAt,
        tx: transaction,
      });
      if (!timeBounds.ok) {
        return res.status(400).json({
          success: false,
          code: timeBounds.code,
          error: VerifyErrorMessages[timeBounds.code],
        });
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
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.SELF_PAYMENT,
          error: VerifyErrorMessages[VerifyErrorCode.SELF_PAYMENT],
        });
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
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.MEMO_MISMATCH,
          error: VerifyErrorMessages[VerifyErrorCode.MEMO_MISMATCH],
        });
      }

      if (!paymentDestinationMatchesInvoice({
        paymentTo: paymentOp.to,
        paymentToMuxed: paymentOp.to_muxed,
        paymentToMuxedId: paymentOp.to_muxed_id,
        invoiceSellerPublicKey: invoice.sellerPublicKey,
        invoiceSellerMuxedAddress: invoice.sellerMuxedAddress,
      })) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.DESTINATION_MISMATCH,
          error: VerifyErrorMessages[VerifyErrorCode.DESTINATION_MISMATCH],
        });
      }

      const receivedAmount = String(invoice.receivedAmount ?? '0');
      const remainingAmount = remainingInvoiceAmount(invoice.amount, receivedAmount);
      const isOverpayment = compareDecimals(paymentOp.amount, remainingAmount) > 0;
      if (
        compareDecimals(paymentOp.amount, '0') <= 0 ||
        (paymentOp.type === 'path_payment_strict_receive' && !isDecimalEqual(paymentOp.amount, remainingAmount))
      ) {
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.AMOUNT_MISMATCH,
          error: VerifyErrorMessages[VerifyErrorCode.AMOUNT_MISMATCH],
        });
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
        return res.status(400).json({
          success: false,
          code: VerifyErrorCode.ASSET_MISMATCH,
          error: VerifyErrorMessages[VerifyErrorCode.ASSET_MISMATCH],
        });
      }

      // The inner source of a fee-bump is the real payer; `paymentOp.from`
      // alone would store the outer fee-bump account.
      const payerPublicKey = paymentOp.source_account ?? paymentOp.from;

      const nextReceivedAmount = addDecimalAmounts(receivedAmount, paymentOp.amount);
      const isPaid = compareDecimals(nextReceivedAmount, String(invoice.amount)) >= 0;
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
      if (isOverpayment) {
        await invoiceService.recordUnmatchedPayment({
          sellerPublicKey: invoice.sellerPublicKey,
          txHash,
          ledger: ledgerSequence,
          payerPublicKey,
          assetCode: opAsset,
          ...(paymentOp.asset_issuer ? { assetIssuer: paymentOp.asset_issuer } : {}),
          amount: subtractDecimalAmounts(paymentOp.amount, remainingAmount),
          ...(transactionMemo ? { memo: String(transactionMemo) } : {}),
          invoiceId: invoice.id,
          reason: 'overpaid',
        });
      }

      res.json({
        success: true,
        data: toInvoiceDTO(updatedInvoice),
        message: isPaid ? 'Payment verified on Stellar' : 'Partial payment recorded on Stellar',
      });
    } catch (error: any) {
      logger.error('Verify payment error', {
        requestId: req.requestId,
        invoiceId: req.params.id,
        ...errorFields(error),
      });
      res.status(500).json({
        success: false,
        code: VerifyErrorCode.VERIFY_FAILED,
        error: VerifyErrorMessages[VerifyErrorCode.VERIFY_FAILED],
      });
    }
  });

  // Record an on-chain reversal by the session seller. Every payment field is
  // independently checked against the original paid invoice before its status
  // changes.
  registerRoute(app, defs.invoices.refundInvoice, sellerOnly, ownedInvoice, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { refundTxHash, paymentTxHash, refundAmount } = req.body ?? {};
      const invoice = res.locals.invoice as Invoice;
      // Escrow refunds are proven by the contract's refund event and carry only
      // the refund hash; they are handled before the classic payment checks.
      if (invoice.settlement === 'escrow') {
        if (invoice.status === 'REFUNDED') {
          return res.status(400).json({ success: false, code: 'ALREADY_REFUNDED', error: 'Invoice has already been refunded' });
        }
        if (typeof refundTxHash !== 'string' || !verifyTxHashSchema.safeParse(refundTxHash).success) {
          return res.status(400).json({ success: false, code: 'INVALID_TX_HASH', error: 'Invalid refund transaction hash' });
        }
        if (invoice.status !== 'ESCROWED') {
          return res.status(400).json({
            success: false,
            code: 'INVOICE_NOT_ESCROWED',
            error: 'Only a funded escrow invoice can be refunded',
          });
        }
        if (await invoiceService.getInvoiceByTxHash(refundTxHash)) {
          return res.status(400).json({ success: false, code: 'TX_HASH_ALREADY_USED', error: 'Transaction hash has already been used' });
        }
        const inspection = await inspectEscrowTransaction(refundTxHash, invoice);
        if (!inspection.ok || inspection.action !== 'refunded') {
          return res.status(400).json({
            success: false,
            code: 'REFUND_MISMATCH',
            error: inspection.error ?? 'Escrow refund event does not match this invoice',
          });
        }
        const updated = await invoiceService.markAsRefunded(
          id,
          refundTxHash,
          inspection.event?.ledger,
          inspection.event?.closedAt,
        );
        return res.json({ success: true, data: toInvoiceDTO(updated), message: 'Escrow refund verified on Soroban' });
      }
      if (
        typeof refundTxHash !== 'string' ||
        typeof paymentTxHash !== 'string' ||
        (typeof refundAmount !== 'string' && typeof refundAmount !== 'number')
      ) {
        return res.status(400).json({
          success: false,
          code: 'REFUND_FIELDS_REQUIRED',
          error: 'refundTxHash, paymentTxHash and refundAmount are required',
        });
      }
      if (!verifyTxHashSchema.safeParse(refundTxHash).success ||
          !verifyTxHashSchema.safeParse(paymentTxHash).success) {
        return res.status(400).json({ success: false, code: 'INVALID_TX_HASH', error: 'Transaction hash is invalid' });
      }
      let refundStroops: bigint;
      try {
        refundStroops = amountToStroops(refundAmount);
      } catch {
        return res.status(400).json({ success: false, code: 'INVALID_REFUND_AMOUNT', error: 'Refund amount must be a positive amount with at most seven decimal places' });
      }
      if (refundStroops <= 0n) {
        return res.status(400).json({ success: false, code: 'INVALID_REFUND_AMOUNT', error: 'Refund amount must be positive' });
      }

      const refundAmountString = String(refundAmount);
      const refundOwner = await invoiceService.getInvoiceByTxHash(refundTxHash);
      const priorRefund = (refundOwner?.refunds ?? []).find((refund: any) => refund.txHash === refundTxHash);
      if (refundOwner) {
        if (
          refundOwner.id === invoice.id &&
          priorRefund &&
          priorRefund.paymentTxHash === paymentTxHash &&
          isDecimalEqual(priorRefund.amount, refundAmountString)
        ) {
          return res.json({ success: true, data: toInvoiceDTO(refundOwner), message: 'Refund already verified on Stellar' });
        }
        return res.status(400).json({ success: false, code: 'TX_HASH_ALREADY_USED', error: 'Transaction hash has already been used' });
      }
      if (invoice.status === 'REFUNDED') {
        return res.status(400).json({ success: false, code: 'ALREADY_REFUNDED', error: 'Invoice has already been refunded' });
      }
      if (invoice.status !== 'PAID' && invoice.status !== 'PARTIALLY_REFUNDED') {
        return res.status(400).json({ success: false, code: 'INVOICE_NOT_PAID', error: 'Only a paid invoice can be refunded' });
      }
      const selectedPayment = (invoice.payments ?? []).find((payment: any) => payment.txHash === paymentTxHash) ??
        (invoice.paymentTxHash === paymentTxHash && invoice.payerPublicKey
          ? {
              txHash: invoice.paymentTxHash,
              payerPublicKey: invoice.payerPublicKey,
              amount: String(invoice.amount),
            }
          : undefined);
      if (!selectedPayment) {
        return res.status(400).json({ success: false, code: 'PAYMENT_NOT_FOUND', error: 'Choose a payment recorded on this invoice' });
      }

      const { transaction, operations } = await stellarService.getTransaction(refundTxHash);
      if (transaction?.successful !== true) {
        return res.status(400).json({ success: false, code: 'REFUND_FAILED', error: 'Refund transaction was not successful on Stellar' });
      }
      if (
        !Array.isArray(operations) ||
        operations.length !== 1 ||
        !['payment', 'create_claimable_balance'].includes(operations[0]?.type)
      ) {
        return res.status(400).json({ success: false, code: 'NO_PAYMENT_OPERATION', error: 'Refund transaction must contain exactly one payment or claimable-balance operation' });
      }
      const paymentOp = operations[0];
      const isClaimableRefund = paymentOp.type === 'create_claimable_balance';
      const rawSource = paymentOp.source_account ?? paymentOp.from ?? transaction.source_account;
      const refundSourceBase = typeof rawSource === 'string' && StrKey.isValidMed25519PublicKey(rawSource)
        ? extractBaseAddress(rawSource)
        : rawSource;
      let refundDestination: string | undefined;
      if (isClaimableRefund) {
        const claimant = paymentOp.claimants;
        refundDestination = Array.isArray(claimant) &&
          claimant.length === 1 &&
          claimant[0]?.predicate?.unconditional === true &&
          typeof claimant[0]?.destination === 'string'
          ? (StrKey.isValidMed25519PublicKey(claimant[0].destination)
              ? extractBaseAddress(claimant[0].destination)
              : claimant[0].destination)
          : undefined;
      } else {
        refundDestination = typeof paymentOp.to === 'string' && StrKey.isValidMed25519PublicKey(paymentOp.to)
          ? extractBaseAddress(paymentOp.to)
          : paymentOp.to;
      }
      let opIsNative: boolean;
      let opAsset: string;
      let opAssetIssuer: string | undefined;
      if (isClaimableRefund) {
        const assetString = typeof paymentOp.asset === 'string' ? paymentOp.asset : '';
        const [code, issuer] = assetString.includes(':') ? assetString.split(':') : [assetString, undefined];
        opIsNative = assetString === 'native';
        opAsset = opIsNative ? 'XLM' : code;
        opAssetIssuer = opIsNative ? undefined : issuer;
      } else {
        opIsNative = paymentOp.asset_type === 'native';
        opAsset = opIsNative ? 'XLM' : paymentOp.asset_code;
        opAssetIssuer = paymentOp.asset_issuer;
      }
      const ledger = Number(
        transaction?.ledger_sequence ?? transaction?.ledger_attr ?? transaction?.ledger,
      );
      const transactionAt = new Date(transaction?.created_at);
      if (Number.isNaN(transactionAt.getTime())) {
        return res.status(400).json({ success: false, code: 'MISSING_LEDGER_TIME', error: 'Transaction is missing its ledger time' });
      }
      const previouslyRefunded = (invoice.refunds ?? [])
        .filter((refund: any) => refund.paymentTxHash === paymentTxHash)
        .reduce((sum: string, refund: any) => addDecimalAmounts(sum, refund.amount), '0');
      const remainingForPayment = subtractDecimalAmounts(selectedPayment.amount, previouslyRefunded);
      const payerBase = StrKey.isValidMed25519PublicKey(selectedPayment.payerPublicKey)
        ? extractBaseAddress(selectedPayment.payerPublicKey)
        : selectedPayment.payerPublicKey;
      const sellerMuxedBase = invoice.sellerMuxedAddress
        ? extractBaseAddress(invoice.sellerMuxedAddress)
        : undefined;
      const valid =
        transaction.memo_type === 'text' &&
        transaction.memo === getRefundReference(invoice.id) &&
        (refundSourceBase === invoice.sellerPublicKey ||
          (sellerMuxedBase !== undefined && refundSourceBase === sellerMuxedBase)) &&
        refundDestination === payerBase &&
        isDecimalEqual(String(paymentOp.amount), refundAmountString) &&
        compareDecimals(refundAmountString, '0') > 0 &&
        compareDecimals(refundAmountString, remainingForPayment) <= 0 &&
        Number.isSafeInteger(ledger) && ledger > 0 &&
        paymentAssetMatchesInvoice({
          paymentAsset: opAsset,
          invoiceAssetCode: invoice.assetCode,
          paymentAssetIssuer: opAssetIssuer,
          invoiceAssetIssuer: invoice.assetIssuer,
          paymentIsNative: opIsNative,
        });

      if (!valid) {
        return res.status(400).json({ success: false, code: 'REFUND_MISMATCH', error: 'Refund payment does not reverse this invoice' });
      }

      const updated = await invoiceService.recordRefund(id, {
        txHash: refundTxHash,
        paymentTxHash,
        amount: refundAmountString,
        ledger,
        refundedAt: transactionAt,
      });
      return res.json({ success: true, data: toInvoiceDTO(updated), message: 'Refund verified on Stellar' });
    } catch (error: any) {
      logger.error('Refund verification error', { err: error });
      return res.status(typeof error.status === 'number' ? error.status : 500).json({
        success: false,
        code: error.code ?? 'REFUND_VERIFY_FAILED',
        error: error.message || 'Failed to verify refund',
      });
    }
  });

  // Simulate payment — only when ALLOW_SIMULATE=true (local testing)
// Claimable-balance payments (issue #1244). One endpoint covers the three
// on-chain steps: the payer creates the balance (public), the seller claims it
// (seller session, since only the seller may move the invoice to PAID), and
// the payer reclaims it after the grace period.
registerRoute(app, defs.invoices.verifyClaimable, sellerIfPresent, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { txHash } = req.body ?? {};
    const invoice = await invoiceService.getInvoiceById(id);
    if (!invoice) {
      return res.status(404).json({ success: false, code: 'INVOICE_NOT_FOUND', error: 'Invoice not found' });
    }

    // Retrying the same transaction returns the current state instead of a
    // generic hash-reuse error.
    const hashOwner = await invoiceService.getInvoiceByTxHash(txHash);
    if (hashOwner && hashOwner.id !== invoice.id) {
      return res.status(400).json({ success: false, code: 'TX_HASH_ALREADY_USED', error: 'Transaction hash has already been used' });
    }
    if (hashOwner && hashOwner.id === invoice.id && invoice.status !== 'PENDING') {
      return res.json({ success: true, data: toInvoiceDTO(invoice), message: 'Claimable state already recorded' });
    }

    let txDetails: { transaction: any; operations: any[] };
    try {
      txDetails = await stellarService.getTransaction(txHash);
    } catch (error: any) {
      const status = error?.response?.status ?? error?.status;
      if (status === 404 || error?.code === 'TX_NOT_FOUND') {
        return res.status(404).json({ success: false, code: 'TX_NOT_FOUND', error: 'Transaction not found on Stellar' });
      }
      throw error;
    }
    const { transaction, operations } = txDetails;
    if (transaction?.successful !== true) {
      return res.status(400).json({ success: false, code: 'TX_FAILED', error: 'Transaction failed on Stellar' });
    }

    const creationOp = operations.find((op) => op.type === 'create_claimable_balance');
    const claimOp = operations.find((op) => op.type === 'claim_claimable_balance');

    if (creationOp) {
      const result = verifyClaimableCreation(invoice as unknown as ClaimableInvoice, transaction, operations);
      if (!result.ok) {
        return res.status(400).json({ success: false, code: 'CLAIMABLE_MISMATCH', error: result.error });
      }
      const updated = await invoiceService.recordClaimable(
        invoice.id,
        txHash,
        result.balanceId,
        result.payerPublicKey,
        result.ledger,
        result.reclaimAt,
        result.createdAt,
      );
      return res.json({
        success: true,
        data: toInvoiceDTO(updated),
        message: 'Claimable balance recorded, funds are waiting for the seller',
      });
    }

    if (!claimOp) {
      return res.status(400).json({ success: false, code: 'NO_CLAIMABLE_OPERATION', error: 'Transaction has no claimable-balance operation' });
    }

    if (invoice.status !== 'CLAIMABLE' || !invoice.claimableBalanceId) {
      return res.status(409).json({ success: false, code: 'CLAIMABLE_NOT_PENDING', error: 'Invoice has no claimable balance waiting' });
    }
    if (String(claimOp.balance_id ?? '').toLowerCase() !== invoice.claimableBalanceId.toLowerCase()) {
      return res.status(400).json({ success: false, code: 'CLAIMABLE_MISMATCH', error: 'Claimed balance does not belong to this invoice' });
    }

    const claimant = claimOp.source_account ?? transaction.source_account;
    const claimedAt = transaction.created_at ? new Date(transaction.created_at) : new Date();
    const ledger = Number(transaction?.ledger_sequence ?? transaction?.ledger_attr ?? transaction?.ledger);
    if (!Number.isSafeInteger(ledger) || ledger <= 0) {
      return res.status(400).json({ success: false, code: 'MISSING_LEDGER_SEQUENCE', error: 'Transaction is missing a ledger sequence' });
    }

    if (claimant === invoice.sellerPublicKey) {
      if (!req.sellerAccount) {
        return res.status(401).json({ success: false, code: 'SELLER_SESSION_REQUIRED', error: 'Sign in as the seller to record this claim' });
      }
      if (req.sellerAccount !== invoice.sellerPublicKey) {
        return res.status(403).json({ success: false, code: 'SELLER_MISMATCH', error: 'Only the seller can claim this balance' });
      }
      const updated = await invoiceService.markClaimed(invoice.id, invoice.claimableBalanceId, txHash, ledger, claimedAt);
      return res.json({ success: true, data: toInvoiceDTO(updated), message: 'Claimable balance claimed' });
    }

    if (invoice.payerPublicKey && claimant === invoice.payerPublicKey) {
      if (!invoice.claimableReclaimAt || claimedAt < invoice.claimableReclaimAt) {
        return res.status(400).json({ success: false, code: 'CLAIMABLE_NOT_RECLAIMABLE', error: 'The payer cannot reclaim the balance before the grace period ends' });
      }
      const updated = await invoiceService.markClaimableReclaimed(
        invoice.id,
        invoice.claimableBalanceId,
        txHash,
        claimedAt,
      );
      return res.json({ success: true, data: toInvoiceDTO(updated), message: 'Payer reclaimed the claimable balance' });
    }

    return res.status(400).json({ success: false, code: 'CLAIMABLE_SOURCE_MISMATCH', error: 'Claim must come from the seller or the payer' });
  } catch (error: any) {
    logger.error('Claimable verification error', {
      requestId: req.requestId,
      invoiceId: req.params.id,
      ...errorFields(error),
    });
    return res.status(typeof error.status === 'number' ? error.status : 500).json({
      success: false,
      code: error.code ?? 'CLAIMABLE_VERIFY_FAILED',
      error: error.message || 'Failed to verify the claimable balance',
    });
  }
});


  registerRoute(app, defs.invoices.simulatePayment, async (req: Request, res: Response) => {
    try {
      if (!ALLOW_SIMULATE) {
        return res.status(404).json({
          success: false,
          error: 'Endpoint not found',
        });
      }

      const { id } = req.params;
      const invoice = await invoiceService.getInvoiceById(id);

      if (!invoice) {
        return res.status(404).json({
          success: false,
          error: 'Invoice not found',
        });
      }

      if (invoice.status === 'PAID') {
        return res.status(400).json({
          success: false,
          error: 'This invoice has already been paid. Cannot accept duplicate payment.',
        });
      }

      if (invoice.status !== 'PENDING') {
        return res.status(400).json({
          success: false,
          error: 'Invoice is not pending',
        });
      }

      const mockTxHash = `MOCK_TX_${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).substr(2, 8).toUpperCase()}`;
      const mockPayerKey = SIMULATED_PAYER_PUBLIC_KEY;

      const updatedInvoice = await invoiceService.markAsPaid(id, mockTxHash, mockPayerKey, 1);

      res.json({
        success: true,
        data: toInvoiceDTO(updatedInvoice),
        message: 'Payment simulated successfully',
      });
    } catch (error: any) {
      logger.error('Simulate payment error', { err: error });
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to simulate payment',
      });
    }
  });


  // Live Stellar routes are kept in their own router and use the injected Horizon service.
  app.use(createStellarReadRouter(stellarService));

  // Export the session seller's invoices as CSV
  function csvEscapeBackend(value: unknown): string {
    if (value === null || value === undefined) return '';
    const str = String(value);
    if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  async function handleInvoiceCsvExport(req: Request, res: Response) {
    try {
      const { status } = req.query;
      const sellerPublicKey = req.sellerAccount!;

      const exportStatus = typeof status === 'string' && status ? status.toLowerCase() : 'paid';
      if (exportStatus !== 'paid' && exportStatus !== 'all') {
        return res.status(400).json({
          success: false,
          error: 'status must be "paid" or "all"',
        });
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
    } catch (error: any) {
      logger.error('Export CSV error', { err: error });
      res.status(500).json({ success: false, error: error.message || 'Failed to export CSV' });
    }
  }

  // Error handling middleware
  app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
    if ((err as Error & { status?: number }).status === 413) {
      return res.status(413).json({ success: false, code: 'PAYLOAD_TOO_LARGE', error: 'Request body too large.', requestId: req.requestId });
    }
    if ((err as Error & { status?: number }).status === 400) {
      return res.status(400).json({
        success: false,
        code: 'MALFORMED_BODY',
        error: 'Malformed request body',
        requestId: req.requestId,
      });
    }
    logger.error('Unhandled error', {
      requestId: req.requestId,
      invoiceId: typeof req.params?.id === 'string' ? req.params.id : null,
      ...errorFields(err),
    });
    res.status(500).json({
      success: false,
      code: 'INTERNAL_ERROR',
      error: err.message || 'Internal server error',
      requestId: req.requestId,
    });
  });

  // 404 handler
  app.use((req: Request, res: Response) => {
    res.status(404).json({
      success: false,
      code: 'ENDPOINT_NOT_FOUND',
      error: 'Endpoint not found',
      requestId: req.requestId,
    });
  });


    return { app, invoiceEventHub, memoryStorage };
}

export const { app, invoiceEventHub } = createApp({ invoiceService: defaultInvoiceService, memoryStorage: defaultMemoryStorage });
export default app;
