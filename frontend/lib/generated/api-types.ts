/* eslint-disable */
// GENERATED FILE - do not edit. Source: backend/openapi.json
// Regenerate with `cd backend && npm run openapi:generate`.

// ---- Components ----

export type AnchorDigest = {
  invoiceId: string;
  scheme: "quittance-receipt-v1";
  digest: string;
  receiptDigest?: ReceiptDigest;
  receiptFields?: ReceiptFields;
  contractId: string | null;
};

export type BatchAnchorLeaf = {
  invoiceId: string;
  digest: string;
  index: number;
  proof: string[];
};

export type BatchAnchorPlan = {
  seller: string;
  root: string;
  leafCount: number;
  leaves: BatchAnchorLeaf[];
  contractId: string | null;
};

export type BatchAnchorProof = {
  invoiceId: string;
  digest: string;
  root: string;
  txHash: string;
  leafIndex: number;
  leafCount: number;
  proof: string[];
  contractId: string | null;
};

export type BatchCreateResult = {
  count: number;
  invoices: Array<{
    invoice: Invoice;
    paymentUrl: string;
    stellarPaymentUri: string;
    /** Escrow payee split, present when the row created an escrow invoice. */
    payees?: Array<{
      address: string;
      bps: number;
    }>;
  }>;
};

export type CreateInvoiceRequest = {
  amount: string | number;
  settlement?: "classic" | "escrow";
  escrowInvoiceKey?: string;
  holdSecs?: number;
  escrowCreateTxHash?: string;
  lineItems?: Array<{
    label: string;
    quantity: number;
    unitPrice: number;
  }>;
  assetCode?: string;
  assetIssuer?: string;
  sponsorshipEnabled?: boolean;
  description?: string;
  customerName?: string;
  customerEmail?: string;
  sellerName?: string;
  sellerEmail?: string;
  expiresInDays?: number;
  expiresAt?: string;
  sellerPublicKey: string;
  memo?: string;
  feeSponsorshipEnabled?: boolean;
  payees?: Array<{
    address: string;
    bps: number;
  }>;
};

export type CreateInvoiceResult = {
  invoice: Invoice;
  paymentUrl: string;
  /** SEP-7 payment request URI; signed with origin_domain and signature when configured. */
  stellarPaymentUri: string;
  /** SEP-7 transaction request URI (web+stellar:tx) with the invoice payment and callback URL. */
  stellarTxUri?: string;
  /** PNG data URL of the payment page link. */
  qrCode: string;
  /** PNG data URL of the SEP-7 payment URI. */
  stellarQrCode: string;
};

export type DuplicateInvoiceResult = {
  invoice: Invoice;
  paymentUrl: string;
  /** SEP-7 payment request URI; signed with origin_domain and signature when configured. */
  stellarPaymentUri: string;
  /** SEP-7 transaction request URI (web+stellar:tx) with the invoice payment and callback URL. */
  stellarTxUri?: string;
};

export type ErrorEnvelope = {
  success: false;
  /** Stable machine-readable error code. */
  code: string;
  /** Human-readable message. */
  error: string;
  /** Correlation id, also sent as the x-request-id header. */
  requestId: string;
  /** Per-field messages, present when code is VALIDATION_FAILED. */
  fields?: Record<string, string[]>;
  reason?: string;
  /** Per-row field errors, present on batch-create rejections (#1266); nothing was created. */
  rowErrors?: Array<{
    /** Zero-based index of the rejected row in the submitted batch. */
    index: number;
    fields: Record<string, string[]>;
  }>;
  /** Seconds to wait, present on 429. */
  retryAfter?: number;
  [key: string]: unknown;
};

export type HealthDetail = {
  status: "ok" | "error";
  message?: string;
  service: string;
  version: string;
  network: string;
  networkStatus: string;
  horizonStatus: string;
  environment: string;
  uptime: {
    seconds: number;
    human: string;
  };
  timestamp: string;
  endpoints: {
    health: string;
    detail: string;
    live: string;
    ready: string;
  };
  latestLedger?: number;
  horizonFreshness?: {
    coreLatestLedger?: number;
    historyLatestLedger?: number;
    ledgerGap?: number;
    latestLedgerClosedAt?: string;
    latestLedgerAgeSeconds?: number;
    stale: boolean;
  };
  sorobanRpc: {
    configured: boolean;
    reachable: boolean;
    latestLedger?: number;
  };
  shuttingDown: boolean;
  storage: StorageCheck;
  jobs: JobStatus[];
  /** True when any job led by this instance is stalled. */
  jobsStalled: boolean;
  keeper: KeeperHealth;
};

export type HealthStatus = {
  status: string;
  timestamp: string;
  service: string;
  mode: string;
  message: string;
  smtp: boolean;
};

export type ImportResult = {
  imported: number;
  skippedIds: string[];
};

export type Invoice = {
  id: string;
  settlement?: "classic" | "escrow";
  escrowContractId?: string;
  tokenContractAddress?: string;
  escrowInvoiceKey?: string;
  holdSecs?: number;
  releaseAfter?: number;
  escrowCreateTxHash?: string;
  fundingTxHash?: string;
  releaseTxHash?: string;
  network: "TESTNET" | "PUBLIC";
  /** Fixed-width 32-byte invoice key (hex) shared with the contracts. */
  invoiceKey: string;
  invoiceNumber?: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  sellerName?: string;
  /** Owner-only: present only when the request establishes the caller as the owning seller. */
  sellerEmail?: string;
  amount: number;
  lineItems?: LineItem[];
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  description?: string;
  customerName?: string;
  /** Owner-only: present only when the request establishes the caller as the owning seller. */
  customerEmail?: string;
  status: InvoiceStatus;
  paymentTxHash?: string;
  claimableBalanceId?: string;
  claimTxHash?: string;
  claimableReclaimAt?: string;
  claimableReclaimedAt?: string;
  payerPublicKey?: string;
  ledger?: number;
  createdAt: string;
  paidAt?: string;
  refundTxHash?: string;
  refundedAt?: string;
  refundLedger?: number;
  refunds: Array<{
    txHash: string;
    paymentTxHash: string;
    amount: string;
    ledger: number;
    refundedAt: string;
  }>;
  refundedAmount: string;
  refundReference: string;
  expiresAt: string;
  originalExpiresAt: string;
  expiryExtended: boolean;
  /** Present when this deployment can sponsor the payer's trustline reserve for this invoice. */
  sponsorshipEnabled?: boolean;
  /** Present when this deployment can sponsor the network fee of this invoice's payment. */
  feeSponsorshipEnabled?: boolean;
  payments: InvoicePayment[];
  receivedAmount: string;
  remainingAmount: string;
  /** Unified quittance-receipt-v1 digest; only set for a paid invoice with a valid settling payment. */
  receiptDigest?: ReceiptDigest;
  /** Inputs of receiptDigest, published so clients can recompute it. */
  receiptFields?: ReceiptFields;
  /** Deprecated legacy string digest, kept one release; not what anchoring writes. */
  deprecatedLegacyProofDigest?: string;
  /** Canonical string of deprecatedLegacyProofDigest. */
  deprecatedLegacyProofCanonical?: string;
  /** On-chain receipt anchor metadata and TTL tracking (#1238). */
  anchor?: {
    txHash?: string;
    ledgerKey?: string;
    liveUntilLedger?: number;
    approximateExpiresAt?: string;
  };
};

export type InvoiceBackupImportRow = {
  id: string;
  sellerPublicKey: string;
  sellerName?: string;
  sellerMuxedAddress?: string;
  amount: number;
  lineItems?: Array<{
    label: string;
    quantity: number;
    unitPrice: number;
  }>;
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  description?: string;
  customerName?: string;
  customerEmail?: string;
  status: "PENDING" | "PAID" | "CLAIMABLE" | "REFUNDED" | "EXPIRED" | "CANCELLED" | "UNCOLLECTIBLE";
  paymentTxHash?: string;
  claimableBalanceId?: string;
  claimTxHash?: string;
  claimableReclaimAt?: string;
  claimableReclaimedAt?: string;
  payerPublicKey?: string;
  ledger?: number;
  refundTxHash?: string;
  refundedAt?: string;
  refundLedger?: number;
  refunds?: Array<{
    txHash: string;
    paymentTxHash: string;
    amount: string;
    ledger: number;
    refundedAt: string;
  }>;
  refundedAmount?: string;
  anchoringTxHash?: string;
  payments?: Array<{
    txHash: string;
    amount: string;
    payerPublicKey: string;
    ledger: number;
    paidAt: string;
  }>;
  receivedAmount?: string;
  createdAt: string;
  paidAt?: string;
  expiresAt: string;
  originalExpiresAt?: string;
  expiryExtended?: boolean;
};

/** Invoice as saved in a backup. customerEmail is present only with includeCustomerEmail=true. */
export type InvoiceBackupRecord = {
  id: string;
  settlement?: "classic" | "escrow";
  escrowContractId?: string;
  tokenContractAddress?: string;
  escrowInvoiceKey?: string;
  holdSecs?: number;
  releaseAfter?: number;
  escrowCreateTxHash?: string;
  fundingTxHash?: string;
  releaseTxHash?: string;
  network: "TESTNET" | "PUBLIC";
  /** Fixed-width 32-byte invoice key (hex) shared with the contracts. */
  invoiceKey: string;
  invoiceNumber?: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  sellerName?: string;
  amount: number;
  lineItems?: LineItem[];
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  description?: string;
  customerName?: string;
  /** Owner-only: present only when the request establishes the caller as the owning seller. */
  customerEmail?: string;
  status: InvoiceStatus;
  paymentTxHash?: string;
  claimableBalanceId?: string;
  claimTxHash?: string;
  claimableReclaimAt?: string;
  claimableReclaimedAt?: string;
  payerPublicKey?: string;
  ledger?: number;
  createdAt: string;
  paidAt?: string;
  refundTxHash?: string;
  refundedAt?: string;
  refundLedger?: number;
  refunds: Array<{
    txHash: string;
    paymentTxHash: string;
    amount: string;
    ledger: number;
    refundedAt: string;
  }>;
  refundedAmount: string;
  refundReference: string;
  expiresAt: string;
  originalExpiresAt: string;
  expiryExtended: boolean;
  /** Present when this deployment can sponsor the payer's trustline reserve for this invoice. */
  sponsorshipEnabled?: boolean;
  /** Present when this deployment can sponsor the network fee of this invoice's payment. */
  feeSponsorshipEnabled?: boolean;
  payments: InvoicePayment[];
  receivedAmount: string;
  remainingAmount: string;
  /** On-chain receipt anchor metadata and TTL tracking (#1238). */
  anchor?: {
    txHash?: string;
    ledgerKey?: string;
    liveUntilLedger?: number;
    approximateExpiresAt?: string;
  };
};

export type InvoicePayment = {
  txHash: string;
  amount: string;
  payerPublicKey: string;
  ledger: number;
  paidAt: string;
};

export type InvoiceStats = {
  total_invoices: number;
  paid_invoices: number;
  pending_invoices: number;
  expired_invoices: number;
  uncollectible_invoices?: number;
  total_revenue: number;
  asset_code: string;
};

export type InvoiceStatus = "PENDING" | "ESCROWED" | "PAID" | "CLAIMABLE" | "PARTIALLY_REFUNDED" | "REFUNDED" | "EXPIRED" | "CANCELLED" | "UNCOLLECTIBLE";

export type JobStatus = {
  name: string;
  intervalMs: number;
  timeoutMs: number;
  leader: boolean | null;
  running: boolean;
  runCount: number;
  consecutiveFailures: number;
  lastStartedAt: string | null;
  lastSucceededAt: string | null;
  lastFinishedAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  nextRunAt: string | null;
  /** Led here but no success within 3x the interval. */
  stalled: boolean;
};

export type KeeperHealth = {
  enabled: boolean;
  accountPublicKey: string | null;
  balanceXlm: string | null;
  nextExpiryLedger: number | null;
  nextExpiryApproximateAt: string | null;
  dailySpentStroops: string;
  dailyBudgetStroops: string;
  lastRunAt: string | null;
  lastStopReason: string | null;
};

export type LineItem = {
  label: string;
  quantity: number;
  unitPrice: number;
};

export type OffsetPagination = {
  limit: number;
  offset: number;
  total: number;
};

export type Pagination = {
  limit: number;
  nextCursor?: string;
};

/** Public invoice fields with only the payments made by the session account. */
export type PayerReceipt = {
  id: string;
  settlement?: "classic" | "escrow";
  escrowContractId?: string;
  tokenContractAddress?: string;
  escrowInvoiceKey?: string;
  holdSecs?: number;
  releaseAfter?: number;
  escrowCreateTxHash?: string;
  fundingTxHash?: string;
  releaseTxHash?: string;
  network: "TESTNET" | "PUBLIC";
  /** Fixed-width 32-byte invoice key (hex) shared with the contracts. */
  invoiceKey: string;
  invoiceNumber?: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  sellerName?: string;
  /** Owner-only: present only when the request establishes the caller as the owning seller. */
  sellerEmail?: string;
  amount: number;
  lineItems?: LineItem[];
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  description?: string;
  customerName?: string;
  /** Owner-only: present only when the request establishes the caller as the owning seller. */
  customerEmail?: string;
  status: InvoiceStatus;
  paymentTxHash?: string;
  claimableBalanceId?: string;
  claimTxHash?: string;
  claimableReclaimAt?: string;
  claimableReclaimedAt?: string;
  payerPublicKey?: string;
  ledger?: number;
  createdAt: string;
  paidAt?: string;
  refundTxHash?: string;
  refundedAt?: string;
  refundLedger?: number;
  refunds: Array<{
    txHash: string;
    paymentTxHash: string;
    amount: string;
    ledger: number;
    refundedAt: string;
  }>;
  refundedAmount: string;
  refundReference: string;
  expiresAt: string;
  originalExpiresAt: string;
  expiryExtended: boolean;
  /** Present when this deployment can sponsor the payer's trustline reserve for this invoice. */
  sponsorshipEnabled?: boolean;
  /** Present when this deployment can sponsor the network fee of this invoice's payment. */
  feeSponsorshipEnabled?: boolean;
  payments: InvoicePayment[];
  receivedAmount: string;
  remainingAmount: string;
  /** Unified quittance-receipt-v1 digest; only set for a paid invoice with a valid settling payment. */
  receiptDigest?: ReceiptDigest;
  /** Inputs of receiptDigest, published so clients can recompute it. */
  receiptFields?: ReceiptFields;
  /** Deprecated legacy string digest, kept one release; not what anchoring writes. */
  deprecatedLegacyProofDigest?: string;
  /** Canonical string of deprecatedLegacyProofDigest. */
  deprecatedLegacyProofCanonical?: string;
  /** On-chain receipt anchor metadata and TTL tracking (#1238). */
  anchor?: {
    txHash?: string;
    ledgerKey?: string;
    liveUntilLedger?: number;
    approximateExpiresAt?: string;
  };
  /** Sum this account paid towards the invoice, as a decimal string. */
  payerContribution: string;
};

export type PaymentInfo = {
  paymentUrl: string;
  /** SEP-7 payment request URI; signed with origin_domain and signature when configured. */
  stellarPaymentUri: string;
  /** SEP-7 transaction request URI (web+stellar:tx) with the invoice payment and callback URL. */
  stellarTxUri?: string;
  qrCode: string;
  stellarQrCode: string;
  invoice: Invoice;
};

export type Readiness = {
  status: "ready" | "not_ready" | "shutting_down";
  timestamp: string;
  checks: {
    started: boolean;
    shuttingDown: boolean;
    /** null while shutting down (the database probe is skipped). */
    storage: {
      mode: "memory" | "postgres";
      reachable: boolean;
      migrated: boolean;
      latencyMs: number;
    } | null;
    network: {
      name: string;
      valid: boolean;
    };
    horizonProbed: boolean;
  };
};

export type ReceiptDigest = {
  scheme: "quittance-receipt-v1";
  hex: string;
};

export type ReceiptFields = {
  networkPassphrase: string;
  paymentTxHash: string;
  ledger: number;
  sellerPublicKey: string;
  sellerIsBaseAccountForMuxedAddress: boolean;
  payerPublicKey: string;
  amountStroops: string;
  assetCode: string;
  assetIssuer: string | null;
  memo: string | null;
  invoiceId: string | null;
};

export type RecurringCharge = {
  invoiceId: string;
  period: number;
  amount: number;
  assetCode: string;
  payerPublicKey: string;
  txHash: string;
  ledger: number;
  chargedAt?: string;
  proof: string;
};

export type RecurringSubscription = {
  subscriptionId: string;
  sellerPublicKey: string;
  chargeCount: number;
  totalCharged: number;
  charges: RecurringCharge[];
};

export type SellerDelegate = {
  /** Delegate wallet (G...). */
  account: string;
  role: SellerDelegateRole;
  /** ISO 8601 time the delegation was first granted. */
  createdAt: string;
};

export type SellerDelegateRole = "manager" | "operator" | "viewer";

export type SellerProfile = {
  displayName: string;
  contactEmail: string | null;
  defaultAsset: {
    code: string;
    issuer?: string;
  };
  defaultExpiryDays: number;
  acceptedAssets: Array<{
    code: string;
    issuer?: string;
  }>;
  receiptEmail: boolean;
  preferredMuxedAddress: string | null;
};

export type SellerRole = "owner" | "manager" | "operator" | "viewer";

export type SellerSettings = {
  profile: SellerProfile;
  hasProfile: boolean;
  assets: Array<{
    code: string;
    issuer?: string;
    hasTrustline: boolean;
  }>;
};

export type Sep7CallbackRequest = {
  /** Base64 transaction envelope XDR (SEP-7 callback form field). */
  xdr?: string;
  signed_envelope_xdr?: string;
  signedXdr?: string;
  signedEnvelopeXdr?: string;
  [key: string]: unknown;
};

export type StatusHistoryEntry = {
  status: "CREATED" | "PARTIALLY_PAID" | "PAID" | "CLAIMABLE" | "EXTENDED" | "VOIDED" | "REFUNDED" | "EXPIRED" | "UNCOLLECTIBLE";
  at: string;
  txHash?: string;
  /** Delegate wallet that made the change while acting for the seller. */
  actor?: string;
};

export type StellarAccount = {
  publicKey: string;
  balances: Array<{
    assetCode: string;
    balance: string;
  }>;
  sequence: string;
  subentryCount: number;
};

export type StorageCheck = {
  mode: "memory" | "postgres";
  reachable: boolean;
  migrated: boolean;
  latencyMs: number;
  error?: string;
};

export type WebhookDelivery = {
  id: string;
  eventId: string;
  type: string;
  version: number;
  status: "pending" | "leased" | "delivered" | "dead_letter";
  attempts: number;
  invoiceId: string | null;
  destinationId: string | null;
  sellerPublicKey: string;
  createdAt: string;
  nextAttemptAt: string;
  leaseExpiresAt: string | null;
  lastError: string | null;
  deliveredAt: string | null;
  deadLetteredAt: string | null;
};

export type WebhookDestination = {
  id: string;
  sellerPublicKey: string;
  url: string;
  description: string;
  enabled: boolean;
  eventTypes: string[];
  pinnedIp?: string;
  autoDisabledAt?: string;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
  hasSecret: true;
  secret?: string;
  previousSecretExpiresAt?: string;
};

// ---- Operations ----

/** GET /: Service banner */
export type GetRootResponse = {
  name: string;
  version: string;
  status: string;
  mode: string;
  documentation: string;
  smtp: boolean;
};
export interface GetRootOperation {
  method: "get";
  path: "/";
  responses: {
    200: {
      name: string;
      version: string;
      status: string;
      mode: string;
      documentation: string;
      smtp: boolean;
    };
  };
}

export type AnchorBatchBody = {
  invoiceIds: string[];
  txHash: string;
};
/** POST /api/anchors/batch: Record a confirmed anchor_batch transaction */
export type AnchorBatchResponse = {
  success: true;
  data: {
    root: string;
    leafCount: number;
    txHash: string;
    invoices: Invoice[];
  };
} | {
  success: false;
  code: string;
  error: string;
  retryAfterSeconds: number;
};
export interface AnchorBatchOperation {
  method: "post";
  path: "/api/anchors/batch";
  body: AnchorBatchBody;
  responses: {
    200: {
      success: true;
      data: {
        root: string;
        leafCount: number;
        txHash: string;
        invoices: Invoice[];
      };
    };
    202: {
      success: false;
      code: string;
      error: string;
      retryAfterSeconds: number;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type PrepareBatchAnchorBody = {
  invoiceIds: string[];
};
/** POST /api/anchors/batch/prepare: Build the Merkle root and proofs for a seller batch */
export type PrepareBatchAnchorResponse = {
  success: true;
  data: BatchAnchorPlan;
};
export interface PrepareBatchAnchorOperation {
  method: "post";
  path: "/api/anchors/batch/prepare";
  body: PrepareBatchAnchorBody;
  responses: {
    200: {
      success: true;
      data: BatchAnchorPlan;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type RestoreAnchorParams = {
  /** Invoice id. */
  id: string;
};
/** POST /api/anchors/{id}/restore: Restore an archived on-chain receipt anchor (seller session, rate-limited) */
export type RestoreAnchorResponse = {
  success: true;
  data: {
    status: "restored" | "already_live";
    invoiceId: string;
    ledgerKey: string;
    liveUntilLedger: number;
    approximateExpiresAt: string;
    restoreTxHash?: string;
    extendTxHash?: string;
  };
};
export interface RestoreAnchorOperation {
  method: "post";
  path: "/api/anchors/{id}/restore";
  params: RestoreAnchorParams;
  responses: {
    200: {
      success: true;
      data: {
        status: "restored" | "already_live";
        invoiceId: string;
        ledgerKey: string;
        liveUntilLedger: number;
        approximateExpiresAt: string;
        restoreTxHash?: string;
        extendTxHash?: string;
      };
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type GetIssuerDomainQuery = {
  /** Asset code (1-12 letters or digits). */
  code?: string;
  /** Issuer account (G...). */
  issuer?: string;
};
/** GET /api/assets/issuer-domain: Look up an asset issuer's verified home domain (stellar.toml) */
export type GetIssuerDomainResponse = {
  success: true;
  data: {
    domain: string | null;
  };
};
export interface GetIssuerDomainOperation {
  method: "get";
  path: "/api/assets/issuer-domain";
  query: GetIssuerDomainQuery;
  responses: {
    200: {
      success: true;
      data: {
        domain: string | null;
      };
    };
    400: ErrorEnvelope;
    429: ErrorEnvelope;
    502: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type GetAuthChallengeQuery = {
  /** Seller account (G...) that will sign the challenge. */
  account?: string;
};
/** GET /api/auth/challenge: Get a SEP-10 style challenge transaction for a seller account */
export type GetAuthChallengeResponse = {
  /** Challenge transaction envelope (base64 XDR). */
  transaction: string;
  network_passphrase: string;
};
export interface GetAuthChallengeOperation {
  method: "get";
  path: "/api/auth/challenge";
  query: GetAuthChallengeQuery;
  responses: {
    200: {
      /** Challenge transaction envelope (base64 XDR). */
      transaction: string;
      network_passphrase: string;
    };
    400: ErrorEnvelope;
    429: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** POST /api/auth/logout: Revoke the bearer session */
export type LogoutAuthSessionResponse = {
  ok: true;
};
export interface LogoutAuthSessionOperation {
  method: "post";
  path: "/api/auth/logout";
  responses: {
    200: {
      ok: true;
    };
    401: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** POST /api/auth/logout-all: Revoke every session of the signed-in seller */
export type LogoutAllAuthSessionsResponse = {
  ok: true;
  revoked: number;
};
export interface LogoutAllAuthSessionsOperation {
  method: "post";
  path: "/api/auth/logout-all";
  responses: {
    200: {
      ok: true;
      revoked: number;
    };
    401: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ExchangePayerTokenBody = {
  /** The challenge transaction signed by the paying account (base64 XDR). */
  transaction?: unknown;
};
/** POST /api/auth/payer-token: Exchange a signed challenge for a payer token */
export type ExchangePayerTokenResponse = {
  /** Token for `Authorization: Bearer` on /api/payer/receipts. */
  token: string;
  /** Expiry as Unix seconds. */
  expiresAt: number;
};
export interface ExchangePayerTokenOperation {
  method: "post";
  path: "/api/auth/payer-token";
  body: ExchangePayerTokenBody;
  responses: {
    200: {
      /** Token for `Authorization: Bearer` on /api/payer/receipts. */
      token: string;
      /** Expiry as Unix seconds. */
      expiresAt: number;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    429: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type RefreshAuthSessionBody = {
  /** The refresh token from the last token or refresh response. */
  refreshToken?: unknown;
};
/** POST /api/auth/refresh: Exchange a refresh token for a new access and refresh token */
export type RefreshAuthSessionResponse = {
  /** Access token for `Authorization: Bearer`. */
  token: string;
  /** Single-use refresh token; each refresh returns a new one. */
  refreshToken: string;
  /** Access token expiry as Unix seconds. */
  expiresAt: number;
};
export interface RefreshAuthSessionOperation {
  method: "post";
  path: "/api/auth/refresh";
  body: RefreshAuthSessionBody;
  responses: {
    200: {
      /** Access token for `Authorization: Bearer`. */
      token: string;
      /** Single-use refresh token; each refresh returns a new one. */
      refreshToken: string;
      /** Access token expiry as Unix seconds. */
      expiresAt: number;
    };
    401: ErrorEnvelope;
    429: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** GET /api/auth/session: Return the seller account of the bearer session */
export type GetAuthSessionResponse = {
  account: string;
};
export interface GetAuthSessionOperation {
  method: "get";
  path: "/api/auth/session";
  responses: {
    200: {
      account: string;
    };
    401: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** GET /api/auth/sessions: List the active sessions of the signed-in seller */
export type ListAuthSessionsResponse = {
  sessions: Array<{
    /** Session id (stable across refreshes). */
    id: string;
    issuedAt: number;
    /** Refresh token expiry as Unix seconds. */
    expiresAt: number;
    lastSeen: number;
    current: boolean;
  }>;
};
export interface ListAuthSessionsOperation {
  method: "get";
  path: "/api/auth/sessions";
  responses: {
    200: {
      sessions: Array<{
        /** Session id (stable across refreshes). */
        id: string;
        issuedAt: number;
        /** Refresh token expiry as Unix seconds. */
        expiresAt: number;
        lastSeen: number;
        current: boolean;
      }>;
    };
    401: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ExchangeAuthTokenBody = {
  /** The challenge transaction signed by the seller (base64 XDR). */
  transaction?: unknown;
};
/** POST /api/auth/token: Exchange a signed challenge for a seller session token */
export type ExchangeAuthTokenResponse = {
  /** Access token for `Authorization: Bearer`. */
  token: string;
  /** Single-use refresh token; each refresh returns a new one. */
  refreshToken: string;
  /** Access token expiry as Unix seconds. */
  expiresAt: number;
};
export interface ExchangeAuthTokenOperation {
  method: "post";
  path: "/api/auth/token";
  body: ExchangeAuthTokenBody;
  responses: {
    200: {
      /** Access token for `Authorization: Bearer`. */
      token: string;
      /** Single-use refresh token; each refresh returns a new one. */
      refreshToken: string;
      /** Access token expiry as Unix seconds. */
      expiresAt: number;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    429: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type SyncEscrowEventsBody = {
  /** First ledger to read (positive integer). */
  startLedger?: unknown;
  /** Events per page, 1 to 200 (default 100). */
  limit?: unknown;
};
/** POST /api/escrow/sync: Index escrow contract events from Soroban RPC (operator only) */
export type SyncEscrowEventsResponse = {
  success: true;
  data: {
    fetched: number;
    changed: number;
    skipped: number;
  };
};
export interface SyncEscrowEventsOperation {
  method: "post";
  path: "/api/escrow/sync";
  body: SyncEscrowEventsBody;
  responses: {
    200: {
      success: true;
      data: {
        fetched: number;
        changed: number;
        skipped: number;
      };
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** GET /api/health: Liveness check */
export type GetHealthResponse = HealthStatus;
export interface GetHealthOperation {
  method: "get";
  path: "/api/health";
  responses: {
    200: HealthStatus;
  };
}

/** GET /api/health/detail: Detailed health including a Horizon probe */
export type GetHealthDetailResponse = HealthDetail;
export interface GetHealthDetailOperation {
  method: "get";
  path: "/api/health/detail";
  responses: {
    200: HealthDetail;
    503: HealthDetail;
  };
}

/** GET /api/health/live: Process liveness only */
export type GetHealthLiveResponse = {
  status: "ok";
  timestamp: string;
};
export interface GetHealthLiveOperation {
  method: "get";
  path: "/api/health/live";
  responses: {
    200: {
      status: "ok";
      timestamp: string;
    };
  };
}

/** GET /api/health/ready: Readiness for traffic (storage, network config, first Horizon probe, not draining) */
export type GetHealthReadyResponse = Readiness;
export interface GetHealthReadyOperation {
  method: "get";
  path: "/api/health/ready";
  responses: {
    200: Readiness;
    503: Readiness;
  };
}

export type ListInvoicesQuery = {
  /** PENDING, PAID, REFUNDED, PARTIALLY_REFUNDED, EXPIRED, CANCELLED or UNCOLLECTIBLE (case-insensitive). */
  status?: string;
  assetCode?: string;
  /** YYYY-MM-DD (start of day, UTC) or an ISO date-time with Z or an offset. */
  createdFrom?: string;
  /** YYYY-MM-DD (end of day, UTC) or an ISO date-time with Z or an offset. */
  createdTo?: string;
  cursor?: string;
  /** At least 2 characters after trimming. */
  search?: string;
  /** Integer 1-100 (default 50; larger values are clamped, invalid values use the default). */
  limit?: string;
  /** Ignored by cursor pagination; accepted for compatibility. */
  offset?: string;
};
/** GET /api/invoices: List the session seller's invoices (cursor pagination) */
export type ListInvoicesResponse = {
  success: true;
  data: Invoice[];
  pagination: Pagination;
};
export interface ListInvoicesOperation {
  method: "get";
  path: "/api/invoices";
  query: ListInvoicesQuery;
  responses: {
    200: {
      success: true;
      data: Invoice[];
      pagination: Pagination;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type CreateInvoiceBody = CreateInvoiceRequest;
/** POST /api/invoices: Create an invoice */
export type CreateInvoiceResponse = {
  success: true;
  data: CreateInvoiceResult;
};
export interface CreateInvoiceOperation {
  method: "post";
  path: "/api/invoices";
  body: CreateInvoiceBody;
  responses: {
    201: {
      success: true;
      data: CreateInvoiceResult;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    409: ErrorEnvelope;
    429: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type CreateInvoiceBatchBody = {
  /** Optional; when present it must be the session seller account (or a muxed address of it). The session, not this field, identifies the seller. */
  sellerPublicKey?: string;
  /** Invoice inputs, each shaped like the POST /api/invoices body; sellerPublicKey may be omitted per row and then inherits the session account. */
  invoices?: Array<Record<string, unknown>>;
  [key: string]: unknown;
};
/** POST /api/invoices/batch: Create a batch of invoices atomically (all rows or none) */
export type CreateInvoiceBatchResponse = {
  success: true;
  data: BatchCreateResult;
};
export interface CreateInvoiceBatchOperation {
  method: "post";
  path: "/api/invoices/batch";
  body: CreateInvoiceBatchBody;
  responses: {
    201: {
      success: true;
      data: BatchCreateResult;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    409: ErrorEnvelope;
    413: ErrorEnvelope;
    429: ErrorEnvelope;
    501: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ExportInvoicesCsvAliasQuery = {
  /** "paid" (default) or "all", case-insensitive. */
  status?: string;
};
/** GET /api/invoices/csv: Download invoices as CSV (alias of /api/invoices/export.csv) */
export type ExportInvoicesCsvAliasResponse = string;
export interface ExportInvoicesCsvAliasOperation {
  method: "get";
  path: "/api/invoices/csv";
  query: ExportInvoicesCsvAliasQuery;
  responses: {
    200: string;
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ExportInvoicesQuery = {
  includeCustomerEmail?: "true" | "false";
};
/** GET /api/invoices/export: Download a JSON backup of the session seller's invoices */
export type ExportInvoicesResponse = InvoiceBackupRecord[];
export interface ExportInvoicesOperation {
  method: "get";
  path: "/api/invoices/export";
  query: ExportInvoicesQuery;
  responses: {
    200: InvoiceBackupRecord[];
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ExportInvoicesCsvQuery = {
  /** "paid" (default) or "all", case-insensitive. */
  status?: string;
};
/** GET /api/invoices/export.csv: Download the session seller's invoices as CSV */
export type ExportInvoicesCsvResponse = string;
export interface ExportInvoicesCsvOperation {
  method: "get";
  path: "/api/invoices/export.csv";
  query: ExportInvoicesCsvQuery;
  responses: {
    200: string;
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ImportInvoicesBody = InvoiceBackupImportRow[];
/** POST /api/invoices/import: Import a JSON invoice backup */
export type ImportInvoicesResponse = {
  success: true;
  data: ImportResult;
};
export interface ImportInvoicesOperation {
  method: "post";
  path: "/api/invoices/import";
  body: ImportInvoicesBody;
  responses: {
    200: {
      success: true;
      data: ImportResult;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type LookupInvoicesBody = {
  /** Transaction hashes (64 hex characters). */
  txHashes: string[];
};
/** POST /api/invoices/lookup: Map transaction hashes to the session seller's own invoices */
export type LookupInvoicesResponse = {
  success: true;
  data: Record<string, {
    invoiceId: string;
    invoiceNumber: string;
  }>;
};
export interface LookupInvoicesOperation {
  method: "post";
  path: "/api/invoices/lookup";
  body: LookupInvoicesBody;
  responses: {
    200: {
      success: true;
      data: Record<string, {
        invoiceId: string;
        invoiceNumber: string;
      }>;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** GET /api/invoices/stats: Invoice statistics for the session seller */
export type GetInvoiceStatsResponse = {
  success: true;
  data: InvoiceStats[];
};
export interface GetInvoiceStatsOperation {
  method: "get";
  path: "/api/invoices/stats";
  responses: {
    200: {
      success: true;
      data: InvoiceStats[];
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type GetInvoiceParams = {
  /** Invoice id. */
  id: string;
};
/** GET /api/invoices/{id}: Get an invoice */
export type GetInvoiceResponse = {
  success: true;
  data: Invoice;
};
export interface GetInvoiceOperation {
  method: "get";
  path: "/api/invoices/{id}";
  params: GetInvoiceParams;
  responses: {
    200: {
      success: true;
      data: Invoice;
    };
    404: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type UpdateInvoiceParams = {
  /** Invoice id. */
  id: string;
};
export type UpdateInvoiceBody = {
  description: string;
};
/** PATCH /api/invoices/{id}: Edit the description of a pending invoice (owner only) */
export type UpdateInvoiceResponse = {
  success: true;
  data: Invoice;
};
export interface UpdateInvoiceOperation {
  method: "patch";
  path: "/api/invoices/{id}";
  params: UpdateInvoiceParams;
  body: UpdateInvoiceBody;
  responses: {
    200: {
      success: true;
      data: Invoice;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type AnchorInvoiceParams = {
  /** Invoice id. */
  id: string;
};
export type AnchorInvoiceBody = {
  txHash: string;
  digest: string;
  /** Receipt digest scheme; must be quittance-receipt-v1 when present. */
  scheme?: string;
};
/** POST /api/invoices/{id}/anchor: Record a confirmed on-chain anchor transaction */
export type AnchorInvoiceResponse = {
  success: true;
  data: Invoice;
} | {
  success: false;
  code: string;
  error: string;
  retryAfterSeconds: number;
};
export interface AnchorInvoiceOperation {
  method: "post";
  path: "/api/invoices/{id}/anchor";
  params: AnchorInvoiceParams;
  body: AnchorInvoiceBody;
  responses: {
    200: {
      success: true;
      data: Invoice;
    };
    202: {
      success: false;
      code: string;
      error: string;
      retryAfterSeconds: number;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type GetAnchorProofParams = {
  /** Invoice id. */
  id: string;
};
/** GET /api/invoices/{id}/anchor-proof: Merkle inclusion proof for a batch-anchored invoice (owner only) */
export type GetAnchorProofResponse = {
  success: true;
  data: BatchAnchorProof;
};
export interface GetAnchorProofOperation {
  method: "get";
  path: "/api/invoices/{id}/anchor-proof";
  params: GetAnchorProofParams;
  responses: {
    200: {
      success: true;
      data: BatchAnchorProof;
    };
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type PrepareAnchorParams = {
  /** Invoice id. */
  id: string;
};
export type PrepareAnchorBody = {
  /** Hex SHA-256 digest from proof-digest. */
  digest: string;
  /** Receipt digest scheme; must be quittance-receipt-v1 when present. */
  scheme?: string;
};
/** POST /api/invoices/{id}/anchor/prepare: Check a digest before the wallet signs the anchor transaction */
export type PrepareAnchorResponse = {
  success: true;
  data: AnchorDigest;
};
export interface PrepareAnchorOperation {
  method: "post";
  path: "/api/invoices/{id}/anchor/prepare";
  params: PrepareAnchorParams;
  body: PrepareAnchorBody;
  responses: {
    200: {
      success: true;
      data: AnchorDigest;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type VerifyAnchorParams = {
  /** Invoice id. */
  id: string;
};
/** POST /api/invoices/{id}/anchor/verify: Recheck a recorded receipt anchor against Soroban RPC */
export type VerifyAnchorResponse = {
  success: true;
  data: {
    verified: boolean;
    txHash: string;
    reason?: string;
  };
} | {
  success: false;
  code: string;
  error: string;
  retryAfterSeconds: number;
};
export interface VerifyAnchorOperation {
  method: "post";
  path: "/api/invoices/{id}/anchor/verify";
  params: VerifyAnchorParams;
  responses: {
    200: {
      success: true;
      data: {
        verified: boolean;
        txHash: string;
        reason?: string;
      };
    };
    202: {
      success: false;
      code: string;
      error: string;
      retryAfterSeconds: number;
    };
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type CancelInvoiceParams = {
  /** Invoice id. */
  id: string;
};
/** POST /api/invoices/{id}/cancel: Void a pending invoice (owner only; idempotent) */
export type CancelInvoiceResponse = {
  success: true;
  data: Invoice;
};
export interface CancelInvoiceOperation {
  method: "post";
  path: "/api/invoices/{id}/cancel";
  params: CancelInvoiceParams;
  responses: {
    200: {
      success: true;
      data: Invoice;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type VerifyClaimableParams = {
  /** Invoice id. */
  id: string;
};
export type VerifyClaimableBody = {
  /** 64-character hex transaction hash. */
  txHash: string;
};
/** POST /api/invoices/{id}/claimable/verify: Verify a claimable-balance payment, seller claim, or payer reclaim */
export type VerifyClaimableResponse = {
  success: true;
  data: Invoice;
  message: string;
};
export interface VerifyClaimableOperation {
  method: "post";
  path: "/api/invoices/{id}/claimable/verify";
  params: VerifyClaimableParams;
  body: VerifyClaimableBody;
  responses: {
    200: {
      success: true;
      data: Invoice;
      message: string;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type DuplicateInvoiceParams = {
  /** Invoice id. */
  id: string;
};
export type DuplicateInvoiceBody = {
  copyCustomerEmail?: boolean;
};
/** POST /api/invoices/{id}/duplicate: Duplicate an invoice as a new pending invoice (owner only) */
export type DuplicateInvoiceResponse = {
  success: true;
  data: DuplicateInvoiceResult;
};
export interface DuplicateInvoiceOperation {
  method: "post";
  path: "/api/invoices/{id}/duplicate";
  params: DuplicateInvoiceParams;
  body: DuplicateInvoiceBody;
  responses: {
    201: {
      success: true;
      data: DuplicateInvoiceResult;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ConfirmEscrowInvoiceParams = {
  /** Invoice id. */
  id: string;
};
export type ConfirmEscrowInvoiceBody = {
  /** Escrow create transaction hash. */
  txHash: string;
};
/** POST /api/invoices/{id}/escrow/confirm: Record a verified escrow contract create call (owner only) */
export type ConfirmEscrowInvoiceResponse = {
  success: true;
  data: Invoice;
};
export interface ConfirmEscrowInvoiceOperation {
  method: "post";
  path: "/api/invoices/{id}/escrow/confirm";
  params: ConfirmEscrowInvoiceParams;
  body: ConfirmEscrowInvoiceBody;
  responses: {
    200: {
      success: true;
      data: Invoice;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ExtendInvoiceExpiryParams = {
  /** Invoice id. */
  id: string;
};
export type ExtendInvoiceExpiryBody = {
  /** New expiry; must be later than the current one. */
  expiresAt: string;
};
/** POST /api/invoices/{id}/extend-expiry: Extend an unpaid invoice's expiry once (owner only) */
export type ExtendInvoiceExpiryResponse = {
  success: true;
  data: Invoice;
};
export interface ExtendInvoiceExpiryOperation {
  method: "post";
  path: "/api/invoices/{id}/extend-expiry";
  params: ExtendInvoiceExpiryParams;
  body: ExtendInvoiceExpiryBody;
  responses: {
    200: {
      success: true;
      data: Invoice;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type GetInvoiceHistoryParams = {
  /** Invoice id. */
  id: string;
};
/** GET /api/invoices/{id}/history: Append-only status history (owning seller only) */
export type GetInvoiceHistoryResponse = {
  success: true;
  data: StatusHistoryEntry[];
};
export interface GetInvoiceHistoryOperation {
  method: "get";
  path: "/api/invoices/{id}/history";
  params: GetInvoiceHistoryParams;
  responses: {
    200: {
      success: true;
      data: StatusHistoryEntry[];
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type RecordPartialPaymentParams = {
  /** Invoice id. */
  id: string;
};
export type RecordPartialPaymentBody = {
  /** 64-character hex transaction hash. */
  txHash: string;
};
/** POST /api/invoices/{id}/partial-payment: Record a confirmed partial payment (owning seller only) */
export type RecordPartialPaymentResponse = {
  success: true;
  data: Invoice;
};
export interface RecordPartialPaymentOperation {
  method: "post";
  path: "/api/invoices/{id}/partial-payment";
  params: RecordPartialPaymentParams;
  body: RecordPartialPaymentBody;
  responses: {
    200: {
      success: true;
      data: Invoice;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type GetPaymentInfoParams = {
  /** Invoice id. */
  id: string;
};
/** GET /api/invoices/{id}/payment-info: Payment link, QR codes and SEP-7 URI for an invoice (public) */
export type GetPaymentInfoResponse = {
  success: true;
  data: PaymentInfo;
};
export interface GetPaymentInfoOperation {
  method: "get";
  path: "/api/invoices/{id}/payment-info";
  params: GetPaymentInfoParams;
  responses: {
    200: {
      success: true;
      data: PaymentInfo;
    };
    404: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type GetProofDigestParams = {
  /** Invoice id. */
  id: string;
};
/** GET /api/invoices/{id}/proof-digest: Canonical digest the seller anchors on chain (paid invoices, owner only) */
export type GetProofDigestResponse = {
  success: true;
  data: AnchorDigest;
};
export interface GetProofDigestOperation {
  method: "get";
  path: "/api/invoices/{id}/proof-digest";
  params: GetProofDigestParams;
  responses: {
    200: {
      success: true;
      data: AnchorDigest;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type RefundInvoiceParams = {
  /** Invoice id. */
  id: string;
};
export type RefundInvoiceBody = {
  refundTxHash: string;
  /** Original payment being refunded. Required unless the invoice settles through escrow. */
  paymentTxHash?: string;
  /** Positive amount, at most the remaining refundable amount of that payment. Required unless the invoice settles through escrow. */
  refundAmount?: string | number;
};
/** POST /api/invoices/{id}/refund: Record an on-chain refund of a paid invoice (owner only) */
export type RefundInvoiceResponse = {
  success: true;
  data: Invoice;
  message: string;
};
export interface RefundInvoiceOperation {
  method: "post";
  path: "/api/invoices/{id}/refund";
  params: RefundInvoiceParams;
  body: RefundInvoiceBody;
  responses: {
    200: {
      success: true;
      data: Invoice;
      message: string;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type SendInvoiceParams = {
  /** Invoice id. */
  id: string;
};
/** POST /api/invoices/{id}/send: Queue an invoice email to its customer (owner only) */
export type SendInvoiceResponse = {
  success: true;
  data: {
    messageId: string;
    template: string;
    status: string;
    duplicate: boolean;
  };
};
export interface SendInvoiceOperation {
  method: "post";
  path: "/api/invoices/{id}/send";
  params: SendInvoiceParams;
  responses: {
    202: {
      success: true;
      data: {
        messageId: string;
        template: string;
        status: string;
        duplicate: boolean;
      };
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type SimulatePaymentParams = {
  /** Invoice id. */
  id: string;
};
/** POST /api/invoices/{id}/simulate-payment: Mark an invoice paid without a transaction (ALLOW_SIMULATE=true only) */
export type SimulatePaymentResponse = {
  success: true;
  data: Invoice;
  message: string;
};
export interface SimulatePaymentOperation {
  method: "post";
  path: "/api/invoices/{id}/simulate-payment";
  params: SimulatePaymentParams;
  responses: {
    200: {
      success: true;
      data: Invoice;
      message: string;
    };
    400: ErrorEnvelope;
    404: ErrorEnvelope;
    500: ErrorEnvelope;
  };
}

export type SponsorInvoiceFeeParams = {
  /** Invoice id. */
  id: string;
};
export type SponsorInvoiceFeeBody = {
  innerTransactionXdr: string;
  payerAddress: string;
};
/** POST /api/invoices/{id}/sponsor-fee: Wrap the payer-signed invoice payment in a sponsor-paid fee bump */
export type SponsorInvoiceFeeResponse = {
  success: true;
  data: {
    signedXdr: string;
    hash: string;
  };
};
export interface SponsorInvoiceFeeOperation {
  method: "post";
  path: "/api/invoices/{id}/sponsor-fee";
  params: SponsorInvoiceFeeParams;
  body: SponsorInvoiceFeeBody;
  responses: {
    200: {
      success: true;
      data: {
        signedXdr: string;
        hash: string;
      };
    };
    400: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    429: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type SponsorTrustlineParams = {
  /** Invoice id. */
  id: string;
};
export type SponsorTrustlineBody = {
  payerAddress: string;
};
/** POST /api/invoices/{id}/sponsor-trustline: Get a reserve-sponsored trustline transaction for a payer */
export type SponsorTrustlineResponse = {
  success: true;
  data: {
    xdr: string;
    txHash: string;
    sponsor: string;
    expiresAt: string;
  };
};
export interface SponsorTrustlineOperation {
  method: "post";
  path: "/api/invoices/{id}/sponsor-trustline";
  params: SponsorTrustlineParams;
  body: SponsorTrustlineBody;
  responses: {
    200: {
      success: true;
      data: {
        xdr: string;
        txHash: string;
        sponsor: string;
        expiresAt: string;
      };
    };
    400: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    429: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ConfirmSponsoredTrustlineParams = {
  /** Invoice id. */
  id: string;
};
export type ConfirmSponsoredTrustlineBody = {
  txHash: string;
};
/** POST /api/invoices/{id}/sponsor-trustline/confirm: Record the ledger of a submitted sponsored trustline */
export type ConfirmSponsoredTrustlineResponse = {
  success: true;
  data: {
    txHash: string;
    ledger: number;
  };
};
export interface ConfirmSponsoredTrustlineOperation {
  method: "post";
  path: "/api/invoices/{id}/sponsor-trustline/confirm";
  params: ConfirmSponsoredTrustlineParams;
  body: ConfirmSponsoredTrustlineBody;
  responses: {
    200: {
      success: true;
      data: {
        txHash: string;
        ledger: number;
      };
    };
    400: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    429: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type MarkUncollectibleParams = {
  /** Invoice id. */
  id: string;
};
/** POST /api/invoices/{id}/uncollectible: Mark an invoice uncollectible (owner only; idempotent) */
export type MarkUncollectibleResponse = {
  success: true;
  data: Invoice;
};
export interface MarkUncollectibleOperation {
  method: "post";
  path: "/api/invoices/{id}/uncollectible";
  params: MarkUncollectibleParams;
  responses: {
    200: {
      success: true;
      data: Invoice;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type VerifyPaymentParams = {
  /** Invoice id. */
  id: string;
};
export type VerifyPaymentBody = {
  /** 64-character hex transaction hash. */
  txHash: string;
  /** Unix time in milliseconds when the wallet submitted this transaction. */
  submittedAt?: number;
  /** TESTNET or PUBLIC as reported by the wallet. */
  network?: string;
  networkPassphrase?: string;
  payerName?: string;
  payerEmail?: string;
};
/** POST /api/invoices/{id}/verify: Verify a Stellar payment for an invoice */
export type VerifyPaymentResponse = {
  success: true;
  data: Invoice;
  message: string;
} | {
  success: false;
  code: "TX_PENDING_INGESTION";
  error: string;
};
export interface VerifyPaymentOperation {
  method: "post";
  path: "/api/invoices/{id}/verify";
  params: VerifyPaymentParams;
  body: VerifyPaymentBody;
  responses: {
    200: {
      success: true;
      data: Invoice;
      message: string;
    };
    202: {
      success: false;
      code: "TX_PENDING_INGESTION";
      error: string;
    };
    400: ErrorEnvelope;
    404: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** GET /api/openapi.json: This OpenAPI 3.1 document */
export type GetOpenApiDocumentResponse = {
  openapi: string;
  info: Record<string, unknown>;
  paths: Record<string, unknown>;
  [key: string]: unknown;
};
export interface GetOpenApiDocumentOperation {
  method: "get";
  path: "/api/openapi.json";
  responses: {
    200: {
      openapi: string;
      info: Record<string, unknown>;
      paths: Record<string, unknown>;
      [key: string]: unknown;
    };
  };
}

export type ListPayerReceiptsQuery = {
  /** Page size (default 50, at most 100). */
  limit?: string;
  /** Rows to skip. */
  offset?: string;
};
/** GET /api/payer/receipts: List the invoices the session account paid, newest first */
export type ListPayerReceiptsResponse = {
  success: true;
  data: PayerReceipt[];
  pagination: OffsetPagination;
};
export interface ListPayerReceiptsOperation {
  method: "get";
  path: "/api/payer/receipts";
  query: ListPayerReceiptsQuery;
  responses: {
    200: {
      success: true;
      data: PayerReceipt[];
      pagination: OffsetPagination;
    };
    401: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type GetPayerReceiptParams = {
  /** Invoice id. */
  id: string;
};
/** GET /api/payer/receipts/{id}: Get one receipt of the session account */
export type GetPayerReceiptResponse = {
  success: true;
  data: PayerReceipt;
};
export interface GetPayerReceiptOperation {
  method: "get";
  path: "/api/payer/receipts/{id}";
  params: GetPayerReceiptParams;
  responses: {
    200: {
      success: true;
      data: PayerReceipt;
    };
    401: ErrorEnvelope;
    404: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** GET /api/recurring/subscriptions: List the session seller's recurring subscriptions and their indexed charges */
export type ListRecurringSubscriptionsResponse = {
  success: true;
  data: RecurringSubscription[];
};
export interface ListRecurringSubscriptionsOperation {
  method: "get";
  path: "/api/recurring/subscriptions";
  responses: {
    200: {
      success: true;
      data: RecurringSubscription[];
    };
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type SyncRecurringChargesBody = {
  /** First ledger to read (positive integer). */
  startLedger?: unknown;
  /** Events per page, 1 to 200 (default 100). */
  limit?: unknown;
};
/** POST /api/recurring/sync: Index recurring charge events from Soroban RPC (operator only) */
export type SyncRecurringChargesResponse = {
  success: true;
  data: {
    created: number;
    skipped: number;
    fetched: number;
  };
};
export interface SyncRecurringChargesOperation {
  method: "post";
  path: "/api/recurring/sync";
  body: SyncRecurringChargesBody;
  responses: {
    200: {
      success: true;
      data: {
        created: number;
        skipped: number;
        fetched: number;
      };
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** GET /api/seller/delegates: List the session seller's delegates */
export type ListSellerDelegatesResponse = {
  success: true;
  data: SellerDelegate[];
};
export interface ListSellerDelegatesOperation {
  method: "get";
  path: "/api/seller/delegates";
  responses: {
    200: {
      success: true;
      data: SellerDelegate[];
    };
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type PutSellerDelegateBody = {
  /** Delegate wallet (G...). */
  account?: unknown;
  /** viewer, operator or manager. */
  role?: unknown;
};
/** POST /api/seller/delegates: Grant or change a delegate role */
export type PutSellerDelegateResponse = {
  success: true;
  data: SellerDelegate;
};
export interface PutSellerDelegateOperation {
  method: "post";
  path: "/api/seller/delegates";
  body: PutSellerDelegateBody;
  responses: {
    201: {
      success: true;
      data: SellerDelegate;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    409: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type DeleteSellerDelegateParams = {
  /** Delegate wallet (G...). */
  account: string;
};
/** DELETE /api/seller/delegates/{account}: Revoke a delegate */
export type DeleteSellerDelegateResponse = {
  success: true;
  data: {
    account: string;
  };
};
export interface DeleteSellerDelegateOperation {
  method: "delete";
  path: "/api/seller/delegates/{account}";
  params: DeleteSellerDelegateParams;
  responses: {
    200: {
      success: true;
      data: {
        account: string;
      };
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    404: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** GET /api/seller/memberships: Sellers the session account can act for */
export type ListSellerMembershipsResponse = {
  success: true;
  data: Array<{
    sellerAccount: string;
    role: SellerRole;
  }>;
};
export interface ListSellerMembershipsOperation {
  method: "get";
  path: "/api/seller/memberships";
  responses: {
    200: {
      success: true;
      data: Array<{
        sellerAccount: string;
        role: SellerRole;
      }>;
    };
    401: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** GET /api/seller/profile: The session seller's settings and invoice defaults */
export type GetSellerProfileResponse = {
  success: true;
  data: SellerSettings;
};
export interface GetSellerProfileOperation {
  method: "get";
  path: "/api/seller/profile";
  responses: {
    200: {
      success: true;
      data: SellerSettings;
    };
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type UpdateSellerProfileBody = {
  displayName: string;
  contactEmail: string | null;
  defaultAsset: {
    code: string;
    issuer?: string;
  };
  defaultExpiryDays: number;
  acceptedAssets: Array<{
    code: string;
    issuer?: string;
  }>;
  receiptEmail: boolean;
  preferredMuxedAddress: string | null;
};
/** PUT /api/seller/profile: Save the session seller's settings and invoice defaults */
export type UpdateSellerProfileResponse = {
  success: true;
  data: SellerSettings;
};
export interface UpdateSellerProfileOperation {
  method: "put";
  path: "/api/seller/profile";
  body: UpdateSellerProfileBody;
  responses: {
    200: {
      success: true;
      data: SellerSettings;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    403: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type Sep7CallbackParams = {
  /** Invoice id. */
  invoiceId: string;
};
export type Sep7CallbackBody = Sep7CallbackRequest;
/** POST /api/sep7/callback/{invoiceId}: Accept a wallet-signed SEP-7 callback envelope and settle the invoice */
export type Sep7CallbackResponse = {
  success: true;
  data: Invoice;
  message: string;
  txHash: string;
  replayed: boolean;
};
export interface Sep7CallbackOperation {
  method: "post";
  path: "/api/sep7/callback/{invoiceId}";
  params: Sep7CallbackParams;
  body: Sep7CallbackBody;
  responses: {
    200: {
      success: true;
      data: Invoice;
      message: string;
      txHash: string;
      replayed: boolean;
    };
    400: ErrorEnvelope;
    404: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    502: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type GetStellarAccountQuery = {
  publicKey: string;
};
/** GET /api/stellar/account: Read a Stellar account from Horizon */
export type GetStellarAccountResponse = {
  success: true;
  data: StellarAccount;
};
export interface GetStellarAccountOperation {
  method: "get";
  path: "/api/stellar/account";
  query: GetStellarAccountQuery;
  responses: {
    200: {
      success: true;
      data: StellarAccount;
    };
    400: ErrorEnvelope;
    404: ErrorEnvelope;
    429: ErrorEnvelope;
    502: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type GetStellarPaymentsQuery = {
  publicKey: string;
  limit?: number;
};
/** GET /api/stellar/payments: Read recent account payments from Horizon */
export type GetStellarPaymentsResponse = {
  success: true;
  data: Array<{
    id: string;
    txHash: string;
    from: string;
    to: string;
    amount: string;
    assetCode: string;
    assetIssuer?: string;
    memo?: string;
    memoType?: string;
    ledger: number;
    createdAt: string;
  }>;
};
export interface GetStellarPaymentsOperation {
  method: "get";
  path: "/api/stellar/payments";
  query: GetStellarPaymentsQuery;
  responses: {
    200: {
      success: true;
      data: Array<{
        id: string;
        txHash: string;
        from: string;
        to: string;
        amount: string;
        assetCode: string;
        assetIssuer?: string;
        memo?: string;
        memoType?: string;
        ledger: number;
        createdAt: string;
      }>;
    };
    400: ErrorEnvelope;
    429: ErrorEnvelope;
    502: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type GetStellarTransactionParams = {
  hash: string;
};
/** GET /api/stellar/transaction/{hash}: Read a transaction and its operations from Horizon */
export type GetStellarTransactionResponse = {
  success: true;
  data: {
    transaction: Record<string, unknown>;
    operations: Array<Record<string, unknown>>;
  };
};
export interface GetStellarTransactionOperation {
  method: "get";
  path: "/api/stellar/transaction/{hash}";
  params: GetStellarTransactionParams;
  responses: {
    200: {
      success: true;
      data: {
        transaction: Record<string, unknown>;
        operations: Array<Record<string, unknown>>;
      };
    };
    400: ErrorEnvelope;
    429: ErrorEnvelope;
    502: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ListUnmatchedPaymentsQuery = {
  limit?: number;
  offset?: number;
  invoiceId?: string;
};
/** GET /api/unmatched-payments: List the session seller's unmatched payments */
export type ListUnmatchedPaymentsResponse = {
  success: true;
  data: {
    items: Array<{
      id: string;
      sellerPublicKey: string;
      txHash: string;
      ledger: number;
      payerPublicKey: string;
      assetCode: string;
      assetIssuer?: string;
      amount: string;
      memo?: string;
      invoiceId?: string;
      reason: "overpaid" | "wrong-asset" | "late" | "invoice-closed" | "unknown-memo";
      status: "open" | "refunded" | "dismissed" | "applied";
      resolutionNote?: string;
      refundTxHash?: string;
      createdAt: string;
      resolvedAt?: string;
    }>;
    total: number;
    openCount: number;
    limit: number;
    offset: number;
    nextOffset?: number;
  };
};
export interface ListUnmatchedPaymentsOperation {
  method: "get";
  path: "/api/unmatched-payments";
  query: ListUnmatchedPaymentsQuery;
  responses: {
    200: {
      success: true;
      data: {
        items: Array<{
          id: string;
          sellerPublicKey: string;
          txHash: string;
          ledger: number;
          payerPublicKey: string;
          assetCode: string;
          assetIssuer?: string;
          amount: string;
          memo?: string;
          invoiceId?: string;
          reason: "overpaid" | "wrong-asset" | "late" | "invoice-closed" | "unknown-memo";
          status: "open" | "refunded" | "dismissed" | "applied";
          resolutionNote?: string;
          refundTxHash?: string;
          createdAt: string;
          resolvedAt?: string;
        }>;
        total: number;
        openCount: number;
        limit: number;
        offset: number;
        nextOffset?: number;
      };
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ApplyUnmatchedPaymentParams = {
  id: string;
};
/** POST /api/unmatched-payments/{id}/apply: Apply a recorded late payment to its expired invoice */
export type ApplyUnmatchedPaymentResponse = {
  success: true;
  data: {
    unmatchedPayment: {
      id: string;
      sellerPublicKey: string;
      txHash: string;
      ledger: number;
      payerPublicKey: string;
      assetCode: string;
      assetIssuer?: string;
      amount: string;
      memo?: string;
      invoiceId?: string;
      reason: "overpaid" | "wrong-asset" | "late" | "invoice-closed" | "unknown-memo";
      status: "open" | "refunded" | "dismissed" | "applied";
      resolutionNote?: string;
      refundTxHash?: string;
      createdAt: string;
      resolvedAt?: string;
    };
    invoice: unknown;
  };
};
export interface ApplyUnmatchedPaymentOperation {
  method: "post";
  path: "/api/unmatched-payments/{id}/apply";
  params: ApplyUnmatchedPaymentParams;
  responses: {
    200: {
      success: true;
      data: {
        unmatchedPayment: {
          id: string;
          sellerPublicKey: string;
          txHash: string;
          ledger: number;
          payerPublicKey: string;
          assetCode: string;
          assetIssuer?: string;
          amount: string;
          memo?: string;
          invoiceId?: string;
          reason: "overpaid" | "wrong-asset" | "late" | "invoice-closed" | "unknown-memo";
          status: "open" | "refunded" | "dismissed" | "applied";
          resolutionNote?: string;
          refundTxHash?: string;
          createdAt: string;
          resolvedAt?: string;
        };
        invoice: unknown;
      };
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ResolveUnmatchedPaymentParams = {
  id: string;
};
export type ResolveUnmatchedPaymentBody = {
  action: "refund" | "dismiss";
  refundTxHash?: string;
  note?: string;
};
/** POST /api/unmatched-payments/{id}/resolve: Dismiss or verify a refund for an unmatched payment */
export type ResolveUnmatchedPaymentResponse = {
  success: true;
  data: {
    id: string;
    sellerPublicKey: string;
    txHash: string;
    ledger: number;
    payerPublicKey: string;
    assetCode: string;
    assetIssuer?: string;
    amount: string;
    memo?: string;
    invoiceId?: string;
    reason: "overpaid" | "wrong-asset" | "late" | "invoice-closed" | "unknown-memo";
    status: "open" | "refunded" | "dismissed" | "applied";
    resolutionNote?: string;
    refundTxHash?: string;
    createdAt: string;
    resolvedAt?: string;
  };
};
export interface ResolveUnmatchedPaymentOperation {
  method: "post";
  path: "/api/unmatched-payments/{id}/resolve";
  params: ResolveUnmatchedPaymentParams;
  body: ResolveUnmatchedPaymentBody;
  responses: {
    200: {
      success: true;
      data: {
        id: string;
        sellerPublicKey: string;
        txHash: string;
        ledger: number;
        payerPublicKey: string;
        assetCode: string;
        assetIssuer?: string;
        amount: string;
        memo?: string;
        invoiceId?: string;
        reason: "overpaid" | "wrong-asset" | "late" | "invoice-closed" | "unknown-memo";
        status: "open" | "refunded" | "dismissed" | "applied";
        resolutionNote?: string;
        refundTxHash?: string;
        createdAt: string;
        resolvedAt?: string;
      };
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ListWebhookDeliveriesQuery = {
  limit?: number;
  status?: "pending" | "leased" | "delivered" | "dead_letter";
  invoiceId?: string;
  destinationId?: string;
};
/** GET /api/webhooks/deliveries: List webhook deliveries for the signed-in seller */
export type ListWebhookDeliveriesResponse = {
  success: true;
  data: WebhookDelivery[];
};
export interface ListWebhookDeliveriesOperation {
  method: "get";
  path: "/api/webhooks/deliveries";
  query: ListWebhookDeliveriesQuery;
  responses: {
    200: {
      success: true;
      data: WebhookDelivery[];
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type ReplayWebhookDeliveryParams = {
  id: string;
};
/** POST /api/webhooks/deliveries/{id}/replay: Replay a completed webhook delivery owned by the signed-in seller */
export type ReplayWebhookDeliveryResponse = {
  success: true;
  data: WebhookDelivery;
};
export interface ReplayWebhookDeliveryOperation {
  method: "post";
  path: "/api/webhooks/deliveries/{id}/replay";
  params: ReplayWebhookDeliveryParams;
  responses: {
    200: {
      success: true;
      data: WebhookDelivery;
    };
    401: ErrorEnvelope;
    404: ErrorEnvelope;
    409: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** GET /api/webhooks/destinations: List webhook destinations for the signed-in seller */
export type ListWebhookDestinationsResponse = {
  success: true;
  data: WebhookDestination[];
};
export interface ListWebhookDestinationsOperation {
  method: "get";
  path: "/api/webhooks/destinations";
  responses: {
    200: {
      success: true;
      data: WebhookDestination[];
    };
    401: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type CreateWebhookDestinationBody = {
  url: string;
  description?: string;
  enabled?: boolean;
  eventTypes?: Array<"invoice.created" | "invoice.partially_paid" | "invoice.paid" | "invoice.refunded" | "invoice.expired" | "invoice.voided" | "invoice.uncollectible">;
};
/** POST /api/webhooks/destinations: Create a webhook destination for the signed-in seller */
export type CreateWebhookDestinationResponse = {
  success: true;
  data: WebhookDestination;
};
export interface CreateWebhookDestinationOperation {
  method: "post";
  path: "/api/webhooks/destinations";
  body: CreateWebhookDestinationBody;
  responses: {
    201: {
      success: true;
      data: WebhookDestination;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    409: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type DeleteWebhookDestinationParams = {
  id: string;
};
/** DELETE /api/webhooks/destinations/{id}: Delete a webhook destination owned by the signed-in seller */
export type DeleteWebhookDestinationResponse = {
  success: true;
  data: {
    deleted: true;
  };
};
export interface DeleteWebhookDestinationOperation {
  method: "delete";
  path: "/api/webhooks/destinations/{id}";
  params: DeleteWebhookDestinationParams;
  responses: {
    200: {
      success: true;
      data: {
        deleted: true;
      };
    };
    401: ErrorEnvelope;
    404: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type UpdateWebhookDestinationParams = {
  id: string;
};
export type UpdateWebhookDestinationBody = {
  url?: string;
  description?: string;
  enabled?: boolean;
  eventTypes?: Array<"invoice.created" | "invoice.partially_paid" | "invoice.paid" | "invoice.refunded" | "invoice.expired" | "invoice.voided" | "invoice.uncollectible">;
  rotateSecret?: boolean;
  overlapSeconds?: number;
};
/** PATCH /api/webhooks/destinations/{id}: Update a webhook destination owned by the signed-in seller */
export type UpdateWebhookDestinationResponse = {
  success: true;
  data: WebhookDestination;
};
export interface UpdateWebhookDestinationOperation {
  method: "patch";
  path: "/api/webhooks/destinations/{id}";
  params: UpdateWebhookDestinationParams;
  body: UpdateWebhookDestinationBody;
  responses: {
    200: {
      success: true;
      data: WebhookDestination;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    404: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type RotateWebhookDestinationSecretParams = {
  id: string;
};
export type RotateWebhookDestinationSecretBody = {
  overlapSeconds?: number;
};
/** POST /api/webhooks/destinations/{id}/rotate-secret: Rotate a destination secret owned by the signed-in seller */
export type RotateWebhookDestinationSecretResponse = {
  success: true;
  data: WebhookDestination;
};
export interface RotateWebhookDestinationSecretOperation {
  method: "post";
  path: "/api/webhooks/destinations/{id}/rotate-secret";
  params: RotateWebhookDestinationSecretParams;
  body: RotateWebhookDestinationSecretBody;
  responses: {
    200: {
      success: true;
      data: WebhookDestination;
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    404: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

export type TestWebhookDestinationParams = {
  id: string;
};
/** POST /api/webhooks/destinations/{id}/test: Send a signed test event to a destination owned by the signed-in seller */
export type TestWebhookDestinationResponse = {
  success: true;
  data: {
    delivered: boolean;
    statusCode?: number;
    error?: string;
    eventId: string;
  };
};
export interface TestWebhookDestinationOperation {
  method: "post";
  path: "/api/webhooks/destinations/{id}/test";
  params: TestWebhookDestinationParams;
  responses: {
    200: {
      success: true;
      data: {
        delivered: boolean;
        statusCode?: number;
        error?: string;
        eventId: string;
      };
    };
    400: ErrorEnvelope;
    401: ErrorEnvelope;
    404: ErrorEnvelope;
    429: ErrorEnvelope;
    500: ErrorEnvelope;
    503: ErrorEnvelope;
  };
}

/** GET /metrics: Prometheus metrics (bearer METRICS_TOKEN) */
export type GetMetricsResponse = string;
export interface GetMetricsOperation {
  method: "get";
  path: "/metrics";
  responses: {
    200: string;
    401: ErrorEnvelope;
    404: ErrorEnvelope;
  };
}

/** Every operation by operationId. */
export interface Operations {
  getRoot: GetRootOperation;
  anchorBatch: AnchorBatchOperation;
  prepareBatchAnchor: PrepareBatchAnchorOperation;
  restoreAnchor: RestoreAnchorOperation;
  getIssuerDomain: GetIssuerDomainOperation;
  getAuthChallenge: GetAuthChallengeOperation;
  logoutAuthSession: LogoutAuthSessionOperation;
  logoutAllAuthSessions: LogoutAllAuthSessionsOperation;
  exchangePayerToken: ExchangePayerTokenOperation;
  refreshAuthSession: RefreshAuthSessionOperation;
  getAuthSession: GetAuthSessionOperation;
  listAuthSessions: ListAuthSessionsOperation;
  exchangeAuthToken: ExchangeAuthTokenOperation;
  syncEscrowEvents: SyncEscrowEventsOperation;
  getHealth: GetHealthOperation;
  getHealthDetail: GetHealthDetailOperation;
  getHealthLive: GetHealthLiveOperation;
  getHealthReady: GetHealthReadyOperation;
  listInvoices: ListInvoicesOperation;
  createInvoice: CreateInvoiceOperation;
  createInvoiceBatch: CreateInvoiceBatchOperation;
  exportInvoicesCsvAlias: ExportInvoicesCsvAliasOperation;
  exportInvoices: ExportInvoicesOperation;
  exportInvoicesCsv: ExportInvoicesCsvOperation;
  importInvoices: ImportInvoicesOperation;
  lookupInvoices: LookupInvoicesOperation;
  getInvoiceStats: GetInvoiceStatsOperation;
  getInvoice: GetInvoiceOperation;
  updateInvoice: UpdateInvoiceOperation;
  anchorInvoice: AnchorInvoiceOperation;
  getAnchorProof: GetAnchorProofOperation;
  prepareAnchor: PrepareAnchorOperation;
  verifyAnchor: VerifyAnchorOperation;
  cancelInvoice: CancelInvoiceOperation;
  verifyClaimable: VerifyClaimableOperation;
  duplicateInvoice: DuplicateInvoiceOperation;
  confirmEscrowInvoice: ConfirmEscrowInvoiceOperation;
  extendInvoiceExpiry: ExtendInvoiceExpiryOperation;
  getInvoiceHistory: GetInvoiceHistoryOperation;
  recordPartialPayment: RecordPartialPaymentOperation;
  getPaymentInfo: GetPaymentInfoOperation;
  getProofDigest: GetProofDigestOperation;
  refundInvoice: RefundInvoiceOperation;
  sendInvoice: SendInvoiceOperation;
  simulatePayment: SimulatePaymentOperation;
  sponsorInvoiceFee: SponsorInvoiceFeeOperation;
  sponsorTrustline: SponsorTrustlineOperation;
  confirmSponsoredTrustline: ConfirmSponsoredTrustlineOperation;
  markUncollectible: MarkUncollectibleOperation;
  verifyPayment: VerifyPaymentOperation;
  getOpenApiDocument: GetOpenApiDocumentOperation;
  listPayerReceipts: ListPayerReceiptsOperation;
  getPayerReceipt: GetPayerReceiptOperation;
  listRecurringSubscriptions: ListRecurringSubscriptionsOperation;
  syncRecurringCharges: SyncRecurringChargesOperation;
  listSellerDelegates: ListSellerDelegatesOperation;
  putSellerDelegate: PutSellerDelegateOperation;
  deleteSellerDelegate: DeleteSellerDelegateOperation;
  listSellerMemberships: ListSellerMembershipsOperation;
  getSellerProfile: GetSellerProfileOperation;
  updateSellerProfile: UpdateSellerProfileOperation;
  sep7Callback: Sep7CallbackOperation;
  getStellarAccount: GetStellarAccountOperation;
  getStellarPayments: GetStellarPaymentsOperation;
  getStellarTransaction: GetStellarTransactionOperation;
  listUnmatchedPayments: ListUnmatchedPaymentsOperation;
  applyUnmatchedPayment: ApplyUnmatchedPaymentOperation;
  resolveUnmatchedPayment: ResolveUnmatchedPaymentOperation;
  listWebhookDeliveries: ListWebhookDeliveriesOperation;
  replayWebhookDelivery: ReplayWebhookDeliveryOperation;
  listWebhookDestinations: ListWebhookDestinationsOperation;
  createWebhookDestination: CreateWebhookDestinationOperation;
  deleteWebhookDestination: DeleteWebhookDestinationOperation;
  updateWebhookDestination: UpdateWebhookDestinationOperation;
  rotateWebhookDestinationSecret: RotateWebhookDestinationSecretOperation;
  testWebhookDestination: TestWebhookDestinationOperation;
  getMetrics: GetMetricsOperation;
}
