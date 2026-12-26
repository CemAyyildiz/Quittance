/**
 * Shared zod schemas for route definitions. Schemas carrying `meta({ id })`
 * become named components (`#/components/schemas/<id>`) in the OpenAPI
 * document and named types in frontend/lib/generated/api-types.ts.
 */
import { z } from 'zod';
import { createInvoiceSchema } from '../../utils/validation';
import type { ResponseDefinition } from '../define-route';

export const EXAMPLE_SELLER = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
export const EXAMPLE_PAYER = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ';
export const EXAMPLE_TX_HASH = '3389e9f0f1a65f19736cacf544c2e825313e8447f569233bb8db39aa607c8889';
export const EXAMPLE_INVOICE_ID = 'inv_V1StGXR8_Z5jdHi6B';

/** Public key as accepted by handlers that only check presence (not format). */
export const sellerKeyParam = z
  .string()
  .min(1)
  .meta({ description: 'Stellar public key (G...) of the seller.', example: EXAMPLE_SELLER });

export const invoiceIdParams = z.object({
  id: z.string().min(1).meta({ description: 'Invoice id.', example: EXAMPLE_INVOICE_ID }),
});

export const isoDateTime = z.iso.datetime({ offset: true });

export const InvoiceStatus = z
  .enum(['PENDING', 'ESCROWED', 'PAID', 'CLAIMABLE', 'PARTIALLY_REFUNDED', 'REFUNDED', 'EXPIRED', 'CANCELLED', 'UNCOLLECTIBLE'])
  .meta({ id: 'InvoiceStatus' });

export const LineItem = z
  .object({ label: z.string(), quantity: z.number(), unitPrice: z.number() })
  .meta({ id: 'LineItem' });

export const InvoicePayment = z
  .object({
    txHash: z.string(),
    amount: z.string(),
    payerPublicKey: z.string(),
    ledger: z.number().int(),
    paidAt: isoDateTime,
  })
  .meta({ id: 'InvoicePayment' });

const OWNER_ONLY = 'Owner-only: present only when the request establishes the caller as the owning seller.';

/** The single receipt digest (#1263): scheme `quittance-receipt-v1`. */
export const ReceiptDigest = z
  .object({ scheme: z.literal('quittance-receipt-v1'), hex: z.string() })
  .meta({ id: 'ReceiptDigest' });

/** Exactly the inputs of `receiptDigest`, so a client can recompute it (#1263). */
export const ReceiptFields = z
  .object({
    networkPassphrase: z.string(),
    paymentTxHash: z.string(),
    ledger: z.number().int(),
    sellerPublicKey: z.string(),
    sellerIsBaseAccountForMuxedAddress: z.boolean(),
    payerPublicKey: z.string(),
    amountStroops: z.string(),
    assetCode: z.string(),
    assetIssuer: z.string().nullable(),
    memo: z.string().nullable(),
    invoiceId: z.string().nullable(),
  })
  .meta({ id: 'ReceiptFields' });

/** Mirrors InvoiceDTO in src/utils/invoice-dto.ts. */
export const Invoice = z
  .object({
    id: z.string(),
    settlement: z.enum(['classic', 'escrow']).optional(),
    escrowContractId: z.string().optional(),
    tokenContractAddress: z.string().optional(),
    escrowInvoiceKey: z.string().optional(),
    holdSecs: z.number().int().optional(),
    releaseAfter: z.number().int().optional(),
    escrowCreateTxHash: z.string().optional(),
    fundingTxHash: z.string().optional(),
    releaseTxHash: z.string().optional(),
    network: z.enum(['TESTNET', 'PUBLIC']),
    invoiceKey: z.string().meta({ description: 'Fixed-width 32-byte invoice key (hex) shared with the contracts.' }),
    invoiceNumber: z.string().optional(),
    sellerPublicKey: z.string(),
    sellerMuxedAddress: z.string().optional(),
    sellerName: z.string().optional(),
    sellerEmail: z.string().optional().meta({ description: OWNER_ONLY }),
    amount: z.number(),
    lineItems: z.array(LineItem).optional(),
    assetCode: z.string(),
    assetIssuer: z.string().optional(),
    memo: z.string(),
    description: z.string().optional(),
    customerName: z.string().optional(),
    customerEmail: z.string().optional().meta({ description: OWNER_ONLY }),
    status: InvoiceStatus,
    paymentTxHash: z.string().optional(),
    claimableBalanceId: z.string().optional(),
    claimTxHash: z.string().optional(),
    claimableReclaimAt: isoDateTime.optional(),
    claimableReclaimedAt: isoDateTime.optional(),
    payerPublicKey: z.string().optional(),
    ledger: z.number().int().optional(),
    createdAt: isoDateTime,
    paidAt: isoDateTime.optional(),
    refundTxHash: z.string().optional(),
    refundedAt: isoDateTime.optional(),
    refundLedger: z.number().int().optional(),
    refunds: z.array(z.object({
      txHash: z.string(),
      paymentTxHash: z.string(),
      amount: z.string(),
      ledger: z.number().int(),
      refundedAt: isoDateTime,
    })),
    refundedAmount: z.string(),
    refundReference: z.string(),
    expiresAt: isoDateTime,
    originalExpiresAt: isoDateTime,
    expiryExtended: z.boolean(),
    sponsorshipEnabled: z.boolean().optional().meta({
      description: 'Present when this deployment can sponsor the payer\'s trustline reserve for this invoice.',
    }),
    feeSponsorshipEnabled: z.boolean().optional().meta({
      description: 'Present when this deployment can sponsor the network fee of this invoice\'s payment.',
    }),
    payments: z.array(InvoicePayment),
    receivedAmount: z.string(),
    remainingAmount: z.string(),
    receiptDigest: ReceiptDigest.optional().meta({ description: 'Unified quittance-receipt-v1 digest; only set for a paid invoice with a valid settling payment.' }),
    receiptFields: ReceiptFields.optional().meta({ description: 'Inputs of receiptDigest, published so clients can recompute it.' }),
    deprecatedLegacyProofDigest: z.string().optional().meta({ description: 'Deprecated legacy string digest, kept one release; not what anchoring writes.' }),
    deprecatedLegacyProofCanonical: z.string().optional().meta({ description: 'Canonical string of deprecatedLegacyProofDigest.' }),
    anchor: z
      .object({
        txHash: z.string().optional(),
        ledgerKey: z.string().optional(),
        liveUntilLedger: z.number().int().optional(),
        approximateExpiresAt: isoDateTime.optional(),
      })
      .optional()
      .meta({ description: 'On-chain receipt anchor metadata and TTL tracking (#1238).' }),
  })
  .meta({ id: 'Invoice' });

/** One row of the JSON backup returned by /api/invoices/export (and accepted by import). */
export const InvoiceBackupRecord = Invoice.omit({
  sellerEmail: true,
  receiptDigest: true,
  receiptFields: true,
  deprecatedLegacyProofDigest: true,
  deprecatedLegacyProofCanonical: true,
}).meta({
  id: 'InvoiceBackupRecord',
  description: 'Invoice as saved in a backup. customerEmail is present only with includeCustomerEmail=true.',
});

export const StatusHistoryEntry = z
  .object({
    status: z.enum(['CREATED', 'PARTIALLY_PAID', 'PAID', 'CLAIMABLE', 'EXTENDED', 'VOIDED', 'REFUNDED', 'EXPIRED', 'UNCOLLECTIBLE']),
    at: isoDateTime,
    txHash: z.string().optional(),
    actor: z.string().optional().meta({ description: 'Delegate wallet that made the change while acting for the seller.' }),
  })
  .meta({ id: 'StatusHistoryEntry' });

export const InvoiceStats = z
  .object({
    total_invoices: z.number().int(),
    paid_invoices: z.number().int(),
    pending_invoices: z.number().int(),
    expired_invoices: z.number().int(),
    uncollectible_invoices: z.number().int().optional(),
    total_revenue: z.number(),
    asset_code: z.string(),
  })
  .meta({ id: 'InvoiceStats' });

export const PaymentLinks = {
  paymentUrl: z.string(),
  stellarPaymentUri: z.string().meta({
    description: 'SEP-7 payment request URI; signed with origin_domain and signature when configured.',
  }),
  stellarTxUri: z.string().optional().meta({
    description: 'SEP-7 transaction request URI (web+stellar:tx) with the invoice payment and callback URL.',
  }),
};

export const CreateInvoiceResult = z
  .object({
    invoice: Invoice,
    ...PaymentLinks,
    qrCode: z.string().meta({ description: 'PNG data URL of the payment page link.' }),
    stellarQrCode: z.string().meta({ description: 'PNG data URL of the SEP-7 payment URI.' }),
  })
  .meta({ id: 'CreateInvoiceResult' });

export const PaymentInfo = z
  .object({
    ...PaymentLinks,
    qrCode: z.string(),
    stellarQrCode: z.string(),
    invoice: Invoice,
  })
  .meta({ id: 'PaymentInfo' });

export const DuplicateInvoiceResult = z
  .object({ invoice: Invoice, ...PaymentLinks })
  .meta({ id: 'DuplicateInvoiceResult' });

export const AnchorDigest = z
  .object({
    invoiceId: z.string(),
    scheme: z.literal('quittance-receipt-v1'),
    digest: z.string(),
    receiptDigest: ReceiptDigest.optional(),
    receiptFields: ReceiptFields.optional(),
    contractId: z.string().nullable(),
  })
  .meta({ id: 'AnchorDigest' });

export const BatchAnchorLeaf = z
  .object({
    invoiceId: z.string(),
    digest: z.string(),
    index: z.number().int().nonnegative(),
    proof: z.array(z.string()),
  })
  .meta({ id: 'BatchAnchorLeaf' });

export const BatchAnchorPlan = z
  .object({
    seller: z.string(),
    root: z.string(),
    leafCount: z.number().int().positive(),
    leaves: z.array(BatchAnchorLeaf),
    contractId: z.string().nullable(),
  })
  .meta({ id: 'BatchAnchorPlan' });

export const BatchAnchorProof = z
  .object({
    invoiceId: z.string(),
    digest: z.string(),
    root: z.string(),
    txHash: z.string(),
    leafIndex: z.number().int().nonnegative(),
    leafCount: z.number().int().positive(),
    proof: z.array(z.string()),
    contractId: z.string().nullable(),
  })
  .meta({ id: 'BatchAnchorProof' });
/** Result of the atomic batch create (#1266): created invoices in input order. */
export const BatchCreateResult = z
  .object({
    count: z.number().int(),
    invoices: z.array(
      z.object({
        invoice: Invoice,
        paymentUrl: z.string(),
        stellarPaymentUri: z.string(),
        payees: z
          .array(z.object({ address: z.string(), bps: z.number().int() }))
          .optional()
          .meta({ description: 'Escrow payee split, present when the row created an escrow invoice.' }),
      }),
    ),
  })
  .meta({ id: 'BatchCreateResult' });

export const ImportResult = z
  .object({ imported: z.number().int(), skippedIds: z.array(z.string()) })
  .meta({ id: 'ImportResult' });

export const Pagination = z
  .object({ limit: z.number().int(), nextCursor: z.string().optional() })
  .meta({ id: 'Pagination' });

/** Request body for POST /api/invoices — the same schema the handler always used. */
export const CreateInvoiceRequest = createInvoiceSchema.meta({ id: 'CreateInvoiceRequest' });

/**
 * The uniform error envelope (issue #1280). `.loose()` because some routes add
 * route-specific fields (e.g. `reason` on anchor mismatches).
 */
export const ErrorEnvelope = z
  .object({
    success: z.literal(false),
    code: z.string().meta({ description: 'Stable machine-readable error code.' }),
    error: z.string().meta({ description: 'Human-readable message.' }),
    requestId: z.string().meta({ description: 'Correlation id, also sent as the x-request-id header.' }),
    fields: z
      .record(z.string(), z.array(z.string()))
      .optional()
      .meta({ description: 'Per-field messages, present when code is VALIDATION_FAILED.' }),
    reason: z.string().optional(),
    rowErrors: z
      .array(
        z.object({
          index: z.number().int().meta({ description: 'Zero-based index of the rejected row in the submitted batch.' }),
          fields: z.record(z.string(), z.array(z.string())),
        }),
      )
      .optional()
      .meta({ description: 'Per-row field errors, present on batch-create rejections (#1266); nothing was created.' }),
    retryAfter: z.number().optional().meta({ description: 'Seconds to wait, present on 429.' }),
  })
  .loose()
  .meta({ id: 'ErrorEnvelope' });

/** `{ success: true, data }` wrapper used by most JSON routes. */
export function success<T extends z.ZodType>(data: T, extra: z.ZodRawShape = {}) {
  return z.object({ success: z.literal(true), data, ...extra });
}

const ERROR_DESCRIPTIONS: Record<number, string> = {
  400: 'Invalid request or a business rule rejected it.',
  401: 'Missing or invalid credentials.',
  403: 'The caller is not the owning seller.',
  404: 'Not found.',
  409: 'Conflict with the current state.',
  413: 'Request body too large.',
  429: 'Rate limit exceeded.',
  500: 'Unexpected server error.',
  503: 'Service unavailable.',
};

/** Error responses for the given statuses, all using the shared envelope. */
export function errors(...statuses: number[]): Record<number, ResponseDefinition> {
  const out: Record<number, ResponseDefinition> = {};
  for (const status of statuses) {
    out[status] = { description: ERROR_DESCRIPTIONS[status] ?? 'Error.', schema: ErrorEnvelope };
  }
  return out;
}
