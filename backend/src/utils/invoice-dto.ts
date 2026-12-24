import { createHash } from 'crypto';
import { invoiceKeyForNetwork, resolveInvoiceKeyNetwork } from './invoice-key';
import {
  formatStroopsDecimal,
  formatStroopsFixed,
  normalizeStroops,
} from './amount-compare';
import { remainingInvoiceAmount } from './verify-invoice-payment';

import type { StatusEvent, StatusEventStatus } from '../storage/memory-storage';

/** JSON shape of one append-only status history row. */
export interface StatusHistoryEntryDTO {
  status: StatusEventStatus;
  at: string;
  txHash?: string;
  detail?: string;
}

export function toStatusHistoryDTO(event: StatusEvent): StatusHistoryEntryDTO {
  return {
    status: event.status,
    at: event.at.toISOString(),
    ...(event.txHash ? { txHash: event.txHash } : {}),
    ...(event.detail ? { detail: event.detail } : {}),
  };
}

export interface InvoiceDTO {
  id: string;
  /** Stellar network used for payment verification. */
  network: 'TESTNET' | 'PUBLIC';
  /** Fixed-width 32-byte invoice key (hex) derived from domain, network id and id. */
  invoiceKey: string;
  invoiceNumber?: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  sellerName?: string;
  sellerEmail?: string;
  /** Canonical 7-decimal string of the invoice amount (for example 25.0000000). */
  amount: string;
  /** Exact amount in integer stroops, as a decimal string. */
  amountStroops: string;
  /** Compatibility key for older clients: the amount as a JSON number. */
  amountNumeric: number;
  lineItems?: Array<{ label: string; quantity: number; unitPrice: string }>;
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
  payments: Array<{ txHash: string; amount: string; payerPublicKey: string; ledger: number; paidAt: string }>;
  receivedAmount: string;
  remainingAmount: string;
  /** Hex SHA-256 of the canonical proof string; only set when the invoice is paid. */
  proofDigest?: string;
  /** Documented canonical field string used to compute proofDigest; only set when paid. */
  proofCanonical?: string;
}

export interface ProofDigestFields {
  network: string;
  invoiceId: string;
  /** Integer stroops (legacy decimal number/string values are accepted and normalised). */
  amount: bigint | number | string;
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

/**
 * Build the canonical proof string.
 *
 * Field order is fixed (one field per line, joined by `\n`):
 * 1. network
 * 2. invoice id
 * 3. amount (trimmed decimal string derived from integer stroops)
 * 4. asset code
 * 5. issuer (empty string for XLM / missing issuer — never the word "null")
 * 6. memo
 * 7. seller public key
 * 8. payer public key
 * 9. transaction hash
 */
export function buildProofCanonicalString(fields: ProofDigestFields): string {
  const amount = formatStroopsDecimal(normalizeStroops(fields.amount));
  return [
    fields.network,
    fields.invoiceId,
    amount,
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
  return resolveInvoiceKeyNetwork(options?.network);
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
    payments?: Array<{
      txHash: string;
      amount: bigint | number | string;
      payerPublicKey: string;
      ledger: number;
      paidAt: Date;
    }>;
    receivedAmount?: bigint | number | string;
  },
  options?: ToInvoiceDTOOptions,
): InvoiceDTO {
  const originalExpiresAt = invoice.originalExpiresAt ?? invoice.expiresAt;
  const amountStroops = normalizeStroops(invoice.amount);
  const receivedStroops = normalizeStroops(invoice.receivedAmount);
  const remainingStroops = amountStroops > receivedStroops ? amountStroops - receivedStroops : 0n;
  const invoiceNumber = [
    invoice.invoiceNumber,
    invoice.number,
    invoice.invoiceNo,
    invoice.invoice_number,
  ].find((value) => typeof value === 'string' && value.trim());
  const network = resolveNetwork(options);
  const dto: InvoiceDTO = {
    id: invoice.id,
    network,
    invoiceKey: invoiceKeyForNetwork(network, invoice.id),
    ...(invoiceNumber ? { invoiceNumber: invoiceNumber.trim() } : {}),
    sellerPublicKey: invoice.sellerPublicKey,
    ...(invoice.sellerMuxedAddress ? { sellerMuxedAddress: invoice.sellerMuxedAddress } : {}),
    amount: formatStroopsFixed(amountStroops),
    amountStroops: amountStroops.toString(),
    amountNumeric: Number(formatStroopsDecimal(amountStroops)),
    lineItems: invoice.lineItems && invoice.lineItems.length > 0
      ? invoice.lineItems.map((line) => ({
          label: line.label,
          quantity: Number(line.quantity),
          unitPrice: formatStroopsFixed(normalizeStroops(line.unitPrice)),
        }))
      : [
          {
            label: invoice.description?.trim() || 'Item',
            quantity: 1,
            unitPrice: formatStroopsFixed(amountStroops),
          },
        ],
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
    payments: (invoice.payments ?? []).map((payment) => ({
      txHash: payment.txHash,
      amount: formatStroopsFixed(normalizeStroops(payment.amount)),
      payerPublicKey: payment.payerPublicKey,
      ledger: payment.ledger,
      paidAt: payment.paidAt.toISOString(),
    })),
    receivedAmount: formatStroopsDecimal(receivedStroops),
    remainingAmount: formatStroopsDecimal(remainingStroops),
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
      amount: amountStroops,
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

export { remainingInvoiceAmount };
