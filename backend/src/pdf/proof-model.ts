/**
 * The proof document's content, built from the stored invoice (issue #1262).
 *
 * Everything the PDF shows is decided here, as plain JSON: the renderer only
 * lays it out, and a hash of this model keys the cache. Values are formatted
 * without locale or clock so the same invoice state always yields the same
 * model, and therefore the same bytes.
 */
import { createHash } from 'crypto';

import {
  buildReceiptDigest,
  passphraseForNetwork,
  ReceiptDigestError,
} from '../utils/canonical-proof';
import { amountToStroops, formatStroopsDecimal, normalizeStroops } from '../utils/amount-compare';
import type { Invoice } from '../storage/memory-storage';

/** Bump when the layout changes, so cached files and ETags roll over. */
export const PROOF_LAYOUT_VERSION = 2;

export type ProofNetwork = 'TESTNET' | 'PUBLIC';

export interface ProofModel {
  layoutVersion: number;
  title: string;
  status: 'PAID' | 'REFUNDED' | 'PARTIALLY_REFUNDED';
  network: ProofNetwork;
  invoiceId: string;
  invoiceNumber?: string;
  amount: string;
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  destination: string;
  destinationMuxed?: string;
  payerPublicKey: string;
  paymentTxHash: string;
  ledger?: number;
  paidAt: string;
  description?: string;
  sellerName?: string;
  sellerEmail?: string;
  customerName?: string;
  customerEmail?: string;
  lineItems: Array<{ label: string; quantity: string; unitPrice: string; total: string }>;
  payments: Array<{ txHash: string; amount: string; payerPublicKey: string; ledger: number; paidAt: string }>;
  refund?: { txHash: string; refundedAt?: string; ledger?: number; explorerUrl?: string };
  refunds?: Array<{ txHash: string; amount: string; ledger?: number; refundedAt?: string; explorerUrl?: string }>;
  escrow?: {
    contractId: string;
    tokenContractAddress?: string;
    fundingTxHash?: string;
    releaseTxHash?: string;
  };
  anchor?: { txHash: string; explorerUrl?: string };
  digest: { scheme: string; hex: string };
  verifyUrl: string;
  explorerUrl: string;
  /** PDF metadata dates: fixed by the invoice, never the render time. */
  createdAt: string;
  modifiedAt: string;
}

export interface ProofModelOptions {
  network: ProofNetwork;
  frontendUrl: string;
  /** Only the owning seller can opt in; payer links never include it. */
  includeCustomerEmail?: boolean;
}

export type ProofUnavailableReason =
  | 'NOT_PAID'
  | 'NO_ONCHAIN_PAYMENT'
  | 'MISSING_ASSET_ISSUER'
  | 'MISSING_RECEIPT_FIELDS';

export const PROOF_UNAVAILABLE_MESSAGES: Record<ProofUnavailableReason, string> = {
  NOT_PAID: 'A proof exists only for a paid or refunded invoice',
  NO_ONCHAIN_PAYMENT: 'This invoice has no on-chain payment to prove',
  MISSING_ASSET_ISSUER: 'A credit asset payment proof needs the asset issuer',
  // The unified receipt digest (#1263) is never computed from invented
  // inputs (ledger 0, an empty payer), so such an invoice has no proof.
  MISSING_RECEIPT_FIELDS: 'This payment is missing fields the receipt digest needs',
};

export class ProofUnavailableError extends Error {
  constructor(public readonly reason: ProofUnavailableReason, message: string) {
    super(message);
    this.name = 'ProofUnavailableError';
  }
}

const TX_HASH = /^[0-9a-f]{64}$/;

/** Exact decimal string for a stroop amount: 7 decimals, trailing zeros trimmed. */
export function formatStroops(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const fraction = (abs % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

export function formatAmount(value: bigint | number | string): string {
  if (typeof value === 'bigint') return formatStroops(value);
  try {
    return formatStroopsDecimal(amountToStroops(value));
  } catch {
    return String(value);
  }
}

/** `2026-01-15 10:30:00 UTC`: no locale, no time zone of the server. */
export function formatUtc(date: Date | string | undefined): string {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

function iso(date: Date | string | undefined): string | undefined {
  if (!date) return undefined;
  const d = date instanceof Date ? date : new Date(date);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function explorerTxUrl(network: ProofNetwork, txHash: string): string | undefined {
  const hash = txHash.trim().toLowerCase();
  if (!TX_HASH.test(hash)) return undefined;
  return `https://stellar.expert/explorer/${network === 'PUBLIC' ? 'public' : 'testnet'}/tx/${hash}`;
}

function clean(value: string | undefined | null): string | undefined {
  if (typeof value !== 'string') return undefined;
  // Control characters would break lines in the layout; keep newlines in
  // free text and let the renderer wrap.
  const text = value.replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ').trim();
  return text || undefined;
}

/** True when the invoice has a proof: paid (or refunded) by a real on-chain payment. */
export function proofAvailability(
  invoice: Pick<Invoice, 'status' | 'paymentTxHash'> & Partial<Pick<Invoice, 'assetCode' | 'assetIssuer'>>,
): ProofUnavailableReason | null {
  if (
    invoice.status !== 'PAID' &&
    invoice.status !== 'PARTIALLY_REFUNDED' &&
    invoice.status !== 'REFUNDED'
  ) return 'NOT_PAID';
  // A simulated payment stores a MOCK_TX_* hash: no transaction, no proof.
  if (!invoice.paymentTxHash || !TX_HASH.test(invoice.paymentTxHash.toLowerCase())) return 'NO_ONCHAIN_PAYMENT';
  // A credit asset is identified by code AND issuer: without the issuer the
  // proof would be ambiguous between assets that share a code (#1149).
  const assetCode = (invoice.assetCode || 'XLM').trim().toUpperCase();
  const issuer = invoice.assetIssuer?.trim() ?? '';
  if (assetCode !== 'XLM' && (!issuer || /^(null|undefined)$/i.test(issuer))) return 'MISSING_ASSET_ISSUER';
  return null;
}

export function buildProofModel(invoice: Invoice, options: ProofModelOptions): ProofModel {
  const unavailable = proofAvailability(invoice);
  if (unavailable) {
    throw new ProofUnavailableError(unavailable, PROOF_UNAVAILABLE_MESSAGES[unavailable]);
  }

  const network = options.network;
  const paymentTxHash = invoice.paymentTxHash!.toLowerCase();
  // The one receipt digest (#1263), for this proof's network: the same
  // scheme and value the DTO, proof-digest route and anchor publish.
  let digest: { scheme: string; hex: string };
  try {
    digest = buildReceiptDigest(
      { ...invoice, paymentTxHash },
      passphraseForNetwork(network),
    ).digest;
  } catch (error) {
    if (error instanceof ReceiptDigestError) {
      throw new ProofUnavailableError(
        'MISSING_RECEIPT_FIELDS',
        PROOF_UNAVAILABLE_MESSAGES.MISSING_RECEIPT_FIELDS,
      );
    }
    throw error;
  }
  const paidAt = iso(invoice.paidAt) ?? iso(invoice.payments?.at(-1)?.paidAt) ?? iso(invoice.createdAt)!;
  const refundList = (invoice.refunds ?? []).length > 0
    ? invoice.refunds!
    : invoice.refundTxHash
      ? [{
          txHash: invoice.refundTxHash,
          paymentTxHash: invoice.paymentTxHash ?? '',
          amount: String(invoice.amount),
          ledger: invoice.refundLedger ?? 0,
          refundedAt: invoice.refundedAt ?? invoice.createdAt,
        }]
      : [];
  const latestRefund = refundList[refundList.length - 1];
  const refundedAt = (invoice.status === 'REFUNDED' || invoice.status === 'PARTIALLY_REFUNDED')
    ? iso(latestRefund?.refundedAt ?? invoice.refundedAt)
    : undefined;
  const base = options.frontendUrl.replace(/\/+$/, '');

  const invoiceNumber = clean((invoice as { invoiceNumber?: string }).invoiceNumber);
  const lineItems = (invoice.lineItems ?? []).map((line) => {
    const unitPriceStroops = normalizeStroops(line.unitPrice);
    const totalStroops = (normalizeStroops(line.quantity) * unitPriceStroops + 5_000_000n) / 10_000_000n;
    return {
      label: clean(line.label) ?? 'Item',
      quantity: String(line.quantity),
      unitPrice: formatAmount(unitPriceStroops),
      total: formatAmount(totalStroops),
    };
  });

  const model: ProofModel = {
    layoutVersion: PROOF_LAYOUT_VERSION,
    title: `Payment proof ${invoiceNumber ?? invoice.id}`,
    status: invoice.status as 'PAID' | 'REFUNDED' | 'PARTIALLY_REFUNDED',
    network,
    invoiceId: invoice.id,
    amount: formatAmount(invoice.amount),
    assetCode: invoice.assetCode || 'XLM',
    memo: invoice.memo,
    destination: invoice.sellerPublicKey,
    payerPublicKey: invoice.payerPublicKey ?? '',
    paymentTxHash,
    paidAt,
    lineItems,
    payments: (invoice.payments ?? []).map((payment) => ({
      txHash: payment.txHash.toLowerCase(),
      amount: formatAmount(payment.amount),
      payerPublicKey: payment.payerPublicKey,
      ledger: payment.ledger,
      paidAt: iso(payment.paidAt) ?? '',
    })),
    digest,
    verifyUrl: `${base}/verify/${encodeURIComponent(invoice.id)}`,
    explorerUrl: explorerTxUrl(network, paymentTxHash)!,
    createdAt: paidAt,
    modifiedAt: refundedAt && refundedAt > paidAt ? refundedAt : paidAt,
  };

  if (invoiceNumber) model.invoiceNumber = invoiceNumber;
  if (invoice.assetCode !== 'XLM' && invoice.assetIssuer) model.assetIssuer = invoice.assetIssuer.trim();
  if (invoice.sellerMuxedAddress) model.destinationMuxed = invoice.sellerMuxedAddress;
  const ledger = invoice.paymentLedger ?? invoice.ledger;
  if (typeof ledger === 'number') model.ledger = ledger;
  const description = clean(invoice.description);
  if (description) model.description = description;
  const sellerName = clean(invoice.sellerName);
  if (sellerName) model.sellerName = sellerName;
  const sellerEmail = clean(invoice.sellerEmail);
  if (sellerEmail) model.sellerEmail = sellerEmail;
  const customerName = clean(invoice.customerName);
  if (customerName) model.customerName = customerName;
  const customerEmail = clean(invoice.customerEmail);
  if (customerEmail && options.includeCustomerEmail) model.customerEmail = customerEmail;

  if (refundList.length > 0) {
    model.refunds = refundList.map((refund) => {
      const txHash = refund.txHash.toLowerCase();
      return {
        txHash,
        amount: formatAmount(refund.amount),
        ...(typeof refund.ledger === 'number' && refund.ledger > 0 ? { ledger: refund.ledger } : {}),
        ...(iso(refund.refundedAt) ? { refundedAt: iso(refund.refundedAt) } : {}),
        ...(explorerTxUrl(network, txHash) ? { explorerUrl: explorerTxUrl(network, txHash) } : {}),
      };
    });
  }
  if ((invoice.status === 'REFUNDED' || invoice.status === 'PARTIALLY_REFUNDED') && latestRefund) {
    const txHash = latestRefund.txHash.toLowerCase();
    model.refund = {
      txHash,
      ...(iso(latestRefund.refundedAt) ? { refundedAt: iso(latestRefund.refundedAt) } : {}),
      ...(typeof latestRefund.ledger === 'number' && latestRefund.ledger > 0
        ? { ledger: latestRefund.ledger }
        : {}),
      ...(explorerTxUrl(network, txHash) ? { explorerUrl: explorerTxUrl(network, txHash) } : {}),
    };
  }
  if (invoice.anchoringTxHash) {
    const txHash = invoice.anchoringTxHash.toLowerCase();
    model.anchor = {
      txHash,
      ...(explorerTxUrl(network, txHash) ? { explorerUrl: explorerTxUrl(network, txHash) } : {}),
    };
  }

  if (invoice.settlement === 'escrow' && invoice.escrowContractId) {
    const fundingTxHash = invoice.fundingTxHash?.toLowerCase();
    const releaseTxHash = (
      invoice.releaseTxHash ?? (invoice.status === 'PAID' ? invoice.paymentTxHash : undefined)
    )?.toLowerCase();
    if (fundingTxHash || releaseTxHash) {
      model.escrow = {
        contractId: invoice.escrowContractId,
        ...(invoice.tokenContractAddress
          ? { tokenContractAddress: invoice.tokenContractAddress }
          : {}),
        ...(fundingTxHash && TX_HASH.test(fundingTxHash) ? { fundingTxHash } : {}),
        ...(releaseTxHash && TX_HASH.test(releaseTxHash) ? { releaseTxHash } : {}),
      };
    }
  }

  return model;
}

/** Stable hash of everything the document shows; part of the cache key. */
export function proofModelHash(model: ProofModel): string {
  return createHash('sha256').update(stableStringify(model)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}
