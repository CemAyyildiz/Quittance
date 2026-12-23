import { createHash } from 'crypto';
import {
  amountToStroops,
  remainingInvoiceStroops,
  stroopsToCompactDecimal,
  stroopsToDecimal,
} from './amount-compare';

import type { StatusEvent, StatusEventStatus } from '../storage/memory-storage';

/** JSON shape of one append-only status history row. */
export interface StatusHistoryEntryDTO {
  status: StatusEventStatus;
  at: string;
  txHash?: string;
}

export function toStatusHistoryDTO(event: StatusEvent): StatusHistoryEntryDTO {
  return {
    status: event.status,
    at: event.at.toISOString(),
    ...(event.txHash ? { txHash: event.txHash } : {}),
  };
}

export interface InvoiceLineItemDTO {
  label: string;
  quantity: number;
  /** Canonical 7-decimal unit price string. */
  unitPrice: string;
  /** Exact integer stroops as a base-10 string. */
  unitPriceStroops: string;
}

export interface InvoicePaymentDTO {
  txHash: string;
  /** Canonical 7-decimal payment amount string. */
  amount: string;
  /** Exact integer stroops as a base-10 string. */
  amountStroops: string;
  payerPublicKey: string;
  ledger: number;
  paidAt: string;
}

export interface InvoiceDTO {
  id: string;
  /** Stellar network used for payment verification. */
  network: 'TESTNET' | 'PUBLIC';
  invoiceNumber?: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  sellerName?: string;
  sellerEmail?: string;
  /** Canonical 7-decimal Stellar amount string (e.g. "100.0000000"). */
  amount: string;
  /** Exact integer stroops as a base-10 string (e.g. "1000000000"). */
  amountStroops: string;
  /**
   * @deprecated Compatibility numeric amount kept for one release; use `amount` or `amountStroops`.
   */
  amountNumber: number;
  lineItems?: InvoiceLineItemDTO[];
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  description?: string;
  customerName?: string;
  customerEmail?: string;
  status:
    | 'PENDING'
    | 'PAID'
    | 'REFUNDED'
    | 'EXPIRED'
    | 'CANCELLED'
    | 'UNCOLLECTIBLE';
  paymentTxHash?: string;
  payerPublicKey?: string;
  ledger?: number;
  createdAt: string;
  paidAt?: string;
  refundTxHash?: string;
  refundedAt?: string;
  refundLedger?: number;
  expiresAt: string;
  originalExpiresAt: string;
  expiryExtended: boolean;
  payments: InvoicePaymentDTO[];
  receivedAmount: string;
  receivedAmountStroops: string;
  remainingAmount: string;
  remainingAmountStroops: string;
  /** Hex SHA-256 of the canonical proof string; only set when the invoice is paid. */
  proofDigest?: string;
  /** Documented canonical field string used to compute proofDigest; only set when paid. */
  proofCanonical?: string;
}

export interface ProofDigestFields {
  network: string;
  invoiceId: string;
  /** Exact integer stroops (preferred). */
  amountStroops?: bigint;
  /** Invoice amount in stroops (`bigint`) or decimal (`string | number`) when `amountStroops` is omitted. */
  amount?: bigint | number | string;
  assetCode: string;
  /** Empty string for native XLM — never the word "null". */
  assetIssuer: string;
  memo: string;
  sellerPublicKey: string;
  payerPublicKey: string;
  paymentTxHash: string;
}

export interface ToInvoiceDTOOptions {
  /** Stellar network label (e.g. TESTNET / PUBLIC). Defaults to STELLAR_NETWORK or TESTNET. */
  network?: string;
  /** Include contact fields only when the caller has established seller ownership. */
  includePrivateContacts?: boolean;
}

function resolveProofAmountStroops(fields: ProofDigestFields): bigint {
  if (fields.amountStroops !== undefined) {
    return fields.amountStroops;
  }
  if (fields.amount !== undefined) {
    return amountToStroops(fields.amount);
  }
  throw new Error('ProofDigestFields requires amountStroops or amount');
}

/**
 * Build the canonical proof string.
 *
 * Field order is fixed (one field per line, joined by `\n`):
 * 1. network
 * 2. invoice id
 * 3. amount (derived directly from integer stroops with no float formatting)
 * 4. asset code
 * 5. issuer (empty string for XLM / missing issuer — never the word "null")
 * 6. memo
 * 7. seller public key
 * 8. payer public key
 * 9. transaction hash
 */
export function buildProofCanonicalString(fields: ProofDigestFields): string {
  const stroops = resolveProofAmountStroops(fields);
  return [
    fields.network,
    fields.invoiceId,
    stroopsToCompactDecimal(stroops),
    fields.assetCode,
    fields.assetIssuer,
    fields.memo,
    fields.sellerPublicKey,
    fields.payerPublicKey,
    fields.paymentTxHash,
  ].join('\n');
}

/**
 * Hex SHA-256 over the documented canonical proof string.
 * Same inputs always produce the same digest; changing payer or hash differs.
 */
export function computeProofDigest(fields: ProofDigestFields): string {
  return createHash('sha256')
    .update(buildProofCanonicalString(fields), 'utf8')
    .digest('hex');
}

function resolveNetwork(options?: ToInvoiceDTOOptions): 'TESTNET' | 'PUBLIC' {
  return (options?.network || process.env.STELLAR_NETWORK)?.trim().toUpperCase() === 'PUBLIC'
    ? 'PUBLIC'
    : 'TESTNET';
}

export function toInvoiceDTO(
  invoice: {
    id: string;
    invoiceNumber?: string;
    number?: string;
    invoiceNo?: string;
    invoice_number?: string;
    sellerPublicKey: string;
    sellerMuxedAddress?: string;
    sellerName?: string;
    sellerEmail?: string;
    amount: bigint | number | string;
    assetCode: string;
    assetIssuer?: string;
    memo: string;
    description?: string;
    lineItems?: Array<{ label: string; quantity: number; unitPrice: bigint | number | string }>;
    customerName?: string;
    customerEmail?: string;
    status:
      | 'PENDING'
      | 'PAID'
      | 'REFUNDED'
      | 'EXPIRED'
      | 'CANCELLED'
      | 'UNCOLLECTIBLE';
    paymentTxHash?: string;
    payerPublicKey?: string;
    ledger?: number;
    createdAt: Date;
    paidAt?: Date;
    refundTxHash?: string;
    refundedAt?: Date;
    refundLedger?: number;
    expiresAt: Date;
    originalExpiresAt?: Date;
    expiryExtended?: boolean;
    payments?: Array<{ txHash: string; amount: bigint | string | number; payerPublicKey: string; ledger: number; paidAt: Date }>;
    receivedAmount?: bigint | string | number;
  },
  options?: ToInvoiceDTOOptions,
): InvoiceDTO {
  const originalExpiresAt = invoice.originalExpiresAt ?? invoice.expiresAt;
  const invoiceNumber = [
    invoice.invoiceNumber,
    invoice.number,
    invoice.invoiceNo,
    invoice.invoice_number,
  ].find((value) => typeof value === 'string' && value.trim());

  const amountStroops = amountToStroops(invoice.amount);
  const amountDecimal = stroopsToDecimal(amountStroops);
  const receivedStroops =
    invoice.receivedAmount !== undefined ? amountToStroops(invoice.receivedAmount) : 0n;
  const remainingStroops = remainingInvoiceStroops(amountStroops, receivedStroops);

  const mappedLineItems: InvoiceLineItemDTO[] = invoice.lineItems
    ? invoice.lineItems.map((item) => {
        const unitPriceStroops = amountToStroops(item.unitPrice);
        return {
          label: item.label,
          quantity: item.quantity,
          unitPrice: stroopsToDecimal(unitPriceStroops),
          unitPriceStroops: unitPriceStroops.toString(),
        };
      })
    : [
        {
          label: invoice.description?.trim() || 'Item',
          quantity: 1,
          unitPrice: amountDecimal,
          unitPriceStroops: amountStroops.toString(),
        },
      ];

  const mappedPayments: InvoicePaymentDTO[] = (invoice.payments ?? []).map((payment) => {
    const paymentStroops = amountToStroops(payment.amount);
    return {
      txHash: payment.txHash,
      amount: stroopsToDecimal(paymentStroops),
      amountStroops: paymentStroops.toString(),
      payerPublicKey: payment.payerPublicKey,
      ledger: payment.ledger,
      paidAt: payment.paidAt instanceof Date ? payment.paidAt.toISOString() : String(payment.paidAt),
    };
  });

  const dto: InvoiceDTO = {
    id: invoice.id,
    network: resolveNetwork(options),
    ...(invoiceNumber ? { invoiceNumber: invoiceNumber.trim() } : {}),
    sellerPublicKey: invoice.sellerPublicKey,
    ...(invoice.sellerMuxedAddress ? { sellerMuxedAddress: invoice.sellerMuxedAddress } : {}),
    amount: amountDecimal,
    amountStroops: amountStroops.toString(),
    amountNumber: Number(amountDecimal),
    lineItems: mappedLineItems,
    assetCode: invoice.assetCode,
    assetIssuer: invoice.assetIssuer,
    memo: invoice.memo,
    description: invoice.description,
    customerName: invoice.customerName,
    status: invoice.status,
    paymentTxHash: invoice.paymentTxHash,
    payerPublicKey: invoice.payerPublicKey,
    ledger: invoice.ledger,
    createdAt: invoice.createdAt.toISOString(),
    paidAt: invoice.paidAt?.toISOString(),
    refundTxHash: invoice.refundTxHash,
    refundedAt: invoice.refundedAt?.toISOString(),
    refundLedger: invoice.refundLedger,
    expiresAt: invoice.expiresAt.toISOString(),
    originalExpiresAt: originalExpiresAt.toISOString(),
    expiryExtended: invoice.expiryExtended ?? false,
    payments: mappedPayments,
    receivedAmount: stroopsToDecimal(receivedStroops),
    receivedAmountStroops: receivedStroops.toString(),
    remainingAmount: stroopsToDecimal(remainingStroops),
    remainingAmountStroops: remainingStroops.toString(),
  };

  // The label belongs to this invoice; it must never become payment identity.
  if (invoice.sellerName?.trim()) dto.sellerName = invoice.sellerName.trim();

  if (options?.includePrivateContacts) {
    if (invoice.sellerEmail) dto.sellerEmail = invoice.sellerEmail;
    if (invoice.customerEmail) dto.customerEmail = invoice.customerEmail;
  }

  if (
    invoice.status === 'PAID' &&
    invoice.paymentTxHash &&
    invoice.payerPublicKey
  ) {
    const proofFields: ProofDigestFields = {
      network: dto.network,
      invoiceId: invoice.id,
      amountStroops,
      assetCode: invoice.assetCode,
      assetIssuer: invoice.assetIssuer ?? '',
      memo: invoice.memo,
      sellerPublicKey: invoice.sellerPublicKey,
      payerPublicKey: invoice.payerPublicKey,
      paymentTxHash: invoice.paymentTxHash,
    };
    dto.proofCanonical = buildProofCanonicalString(proofFields);
    dto.proofDigest = computeProofDigest(proofFields);
  }

  return dto;
}
