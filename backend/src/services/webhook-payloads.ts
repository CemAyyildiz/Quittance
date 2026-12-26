// Versioned webhook event payloads (issue #1258).
//
// Every payload has the shape:
//   { id, type, version, created_at, data: { invoice } }
// Customer email and customer name are deliberately excluded.
import { formatStroopsDecimal, formatStroopsFixed, normalizeStroops } from '../utils/amount-compare';
import {
  WEBHOOK_PAYLOAD_VERSION,
  type WebhookEventType,
} from './webhook-types';

export interface WebhookInvoiceView {
  id: string;
  sellerPublicKey: string;
  /** Decimal amount for existing v1 receivers. */
  amount: number;
  /** Exact amount in integer stroops, as a decimal string. */
  amountStroops: string;
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  description?: string;
  status: string;
  paymentTxHash?: string;
  payerPublicKey?: string;
  createdAt: string;
  paidAt?: string;
  refundTxHash?: string;
  refundedAt?: string;
  expiresAt: string;
  receivedAmount: string;
  payments: Array<{
    txHash: string;
    amount: string;
    payerPublicKey: string;
    ledger: number;
    paidAt: string;
  }>;
}

export interface WebhookEventPayload {
  id: string;
  type: string;
  version: number;
  created_at: string;
  data: {
    invoice: WebhookInvoiceView;
  };
}

function iso(value: unknown): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value as string);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Project an invoice to the safe, versioned webhook representation. */
export function toWebhookInvoice(invoice: any): WebhookInvoiceView {
  const amountStroops = normalizeStroops(invoice.amount);
  const receivedStroops = normalizeStroops(invoice.receivedAmount ?? '0');
  const view: WebhookInvoiceView = {
    id: String(invoice.id),
    sellerPublicKey: String(invoice.sellerPublicKey),
    amount: Number(formatStroopsDecimal(amountStroops)),
    amountStroops: amountStroops.toString(),
    assetCode: String(invoice.assetCode),
    assetIssuer: invoice.assetIssuer || undefined,
    memo: String(invoice.memo ?? ''),
    description: invoice.description || undefined,
    status: String(invoice.status),
    paymentTxHash: invoice.paymentTxHash || undefined,
    payerPublicKey: invoice.payerPublicKey || undefined,
    createdAt: iso(invoice.createdAt) ?? new Date().toISOString(),
    paidAt: iso(invoice.paidAt),
    refundTxHash: invoice.refundTxHash || undefined,
    refundedAt: iso(invoice.refundedAt),
    expiresAt: iso(invoice.expiresAt) ?? new Date().toISOString(),
    receivedAmount: formatStroopsDecimal(receivedStroops),
    payments: Array.isArray(invoice.payments)
      ? invoice.payments.map((payment: any) => ({
          txHash: String(payment.txHash),
          amount: formatStroopsFixed(normalizeStroops(payment.amount)),
          payerPublicKey: String(payment.payerPublicKey ?? ''),
          ledger: Number(payment.ledger ?? 0),
          paidAt: iso(payment.paidAt) ?? new Date().toISOString(),
        }))
      : [],
  };
  return view;
}

/** Build a versioned event payload. Never includes customer PII. */
export function buildWebhookPayload(
  type: WebhookEventType | typeof import('./webhook-types').WEBHOOK_TEST_EVENT_TYPE,
  invoice: any,
  eventId: string,
  createdAt: Date = new Date(),
): WebhookEventPayload {
  return {
    id: eventId,
    type,
    version: WEBHOOK_PAYLOAD_VERSION,
    created_at: createdAt.toISOString(),
    data: { invoice: toWebhookInvoice(invoice) },
  };
}

/**
 * Legacy flat fields sent to the global operator webhook (`WEBHOOK_URL`) for
 * `invoice.paid`. Existing receivers that read `invoiceId`, `amount`, `asset`,
 * `memo`, `payer` and `txHash` keep working; the versioned envelope is still
 * present alongside them.
 */
export interface LegacyOperatorWebhookFields {
  invoiceId: string;
  /** Canonical 7-decimal amount string. */
  amount: string;
  /** Exact amount in integer stroops, as a decimal string. */
  amountStroops: string;
  asset: string;
  memo: string;
  payer: string;
  txHash: string;
}

export function buildLegacyOperatorWebhookFields(invoice: any): LegacyOperatorWebhookFields {
  const stroops = normalizeStroops(invoice.amount);
  return {
    invoiceId: String(invoice.id),
    amount: formatStroopsFixed(stroops),
    amountStroops: stroops.toString(),
    asset: String(invoice.assetCode),
    memo: String(invoice.memo ?? ''),
    payer: invoice.payerPublicKey ?? '',
    txHash: invoice.paymentTxHash ?? '',
  };
}

/** Payload for the seller-triggered destination test endpoint. */
export function buildWebhookTestPayload(eventId: string, createdAt = new Date()) {
  return {
    id: eventId,
    type: 'webhook.test',
    version: WEBHOOK_PAYLOAD_VERSION,
    created_at: createdAt.toISOString(),
    data: {
      message: 'This is a test delivery from Quittance.',
    },
  };
}
