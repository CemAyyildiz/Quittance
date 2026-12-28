import { createHash } from 'crypto';
import {
  buildReceiptDigest,
  passphraseForNetwork,
  type ReceiptDigest,
  type ReceiptFields,
} from './canonical-proof';
import { invoiceKeyForNetwork, resolveInvoiceKeyNetwork } from './invoice-key';
import { remainingInvoiceAmount } from './verify-invoice-payment';
import { getRefundReference } from './refund-reference';

export type { ReceiptDigest, ReceiptFields };

import type { StatusEvent, StatusEventStatus } from '../storage/memory-storage';

/** JSON shape of one append-only status history row. */
export interface StatusHistoryEntryDTO {
  status: StatusEventStatus;
  at: string;
  txHash?: string;
  actor?: string;
  detail?: string;
}

export function toStatusHistoryDTO(event: StatusEvent): StatusHistoryEntryDTO {
  return {
    status: event.status,
    at: event.at.toISOString(),
    ...(event.txHash ? { txHash: event.txHash } : {}),
    ...(event.actor ? { actor: event.actor } : {}),
    ...(event.detail ? { detail: event.detail } : {}),
  };
}

export interface InvoiceDTO {
  id: string;
  settlement?: 'classic' | 'escrow';
  escrowContractId?: string;
  tokenContractAddress?: string;
  escrowInvoiceKey?: string;
  holdSecs?: number;
  releaseAfter?: number;
  escrowCreateTxHash?: string;
  fundingTxHash?: string;
  releaseTxHash?: string;
  /** Stellar network used for payment verification. */
  network: 'TESTNET' | 'PUBLIC';
  /** Fixed-width 32-byte invoice key (hex) derived from domain, network id and id. */
  invoiceKey: string;
  invoiceNumber?: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  sellerName?: string;
  sellerEmail?: string;
  amount: number;
  lineItems?: Array<{ label: string; quantity: number; unitPrice: number }>;
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  description?: string;
  customerName?: string;
  customerEmail?: string;
  status:
    | 'PENDING'
    | 'ESCROWED'
    | 'PAID'
    | 'CLAIMABLE'
    | 'REFUNDED'
    | 'PARTIALLY_REFUNDED'
    | 'EXPIRED'
    | 'CANCELLED'
    | 'UNCOLLECTIBLE';
  paymentTxHash?: string;
  batchAnchor?: {
    root: string;
    txHash: string;
    leafIndex: number;
    leafCount: number;
    proof: string[];
  };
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
  payments: Array<{ txHash: string; amount: string; payerPublicKey: string; ledger: number; paidAt: string }>;
  receivedAmount: string;
  remainingAmount: string;
  /**
   * The single receipt digest (scheme `quittance-receipt-v1`, issue #1263):
   * the tagged binary encoding reproduced by
   * contracts/quittance_receipt_hash and written on chain by anchoring.
   * Only set for a paid invoice whose settling payment has a valid hash,
   * ledger and payer (a simulated payment has no digest).
   */
  receiptDigest?: ReceiptDigest;
  /**
   * Exactly the inputs of `receiptDigest`, so a client can recompute it.
   * For an invoice settled by several payments these describe the settling
   * payment (the one that completed the total); `payments` lists them all.
   * For a muxed seller, `sellerPublicKey` here is the base account and
   * `sellerIsBaseAccountForMuxedAddress` says so.
   */
  receiptFields?: ReceiptFields;
  /**
   * @deprecated Legacy newline-joined string digest, kept for one release
   * under this explicitly deprecated name. It is not the receipt digest,
   * is not what anchoring writes on chain, and must not be labelled as
   * the proof digest in any UI. Use `receiptDigest`.
   */
  deprecatedLegacyProofDigest?: string;
  /** @deprecated Canonical string of `deprecatedLegacyProofDigest`. */
  deprecatedLegacyProofCanonical?: string;
  /** On-chain receipt anchor metadata and TTL tracking (#1238); present once anchored. */
  anchor?: {
    txHash?: string;
    ledgerKey?: string;
    liveUntilLedger?: number;
    approximateExpiresAt?: string;
  };
}

export interface ProofDigestFields {
  network: string;
  invoiceId: string;
  amount: number | string;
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
 * @deprecated Legacy proof string (issue #1263). Kept only so
 * `deprecatedLegacyProofDigest` stays reproducible for one release; the
 * receipt digest is the tagged binary encoding in canonical-proof.ts.
 * Build the canonical proof string.
 *
 * Field order is fixed (one field per line, joined by `\n`):
 * 1. network
 * 2. invoice id
 * 3. amount (decimal string via String(amount))
 * 4. asset code
 * 5. issuer (empty string for XLM / missing issuer — never the word "null")
 * 6. memo
 * 7. seller public key
 * 8. payer public key
 * 9. transaction hash
 */
export function buildProofCanonicalString(fields: ProofDigestFields): string {
  return [
    fields.network,
    fields.invoiceId,
    String(fields.amount),
    fields.assetCode,
    fields.assetIssuer,
    fields.memo,
    fields.sellerPublicKey,
    fields.payerPublicKey,
    fields.paymentTxHash,
  ].join('\n');
}

/**
 * @deprecated Legacy string digest (issue #1263); use the
 * `quittance-receipt-v1` digest from canonical-proof.ts instead.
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
    settlement?: 'classic' | 'escrow';
    escrowContractId?: string;
    tokenContractAddress?: string;
    escrowInvoiceKey?: string;
    holdSecs?: number;
    releaseAfter?: number;
    escrowCreateTxHash?: string;
    fundingTxHash?: string;
    releaseTxHash?: string;
    invoiceNumber?: string;
    number?: string;
    invoiceNo?: string;
    invoice_number?: string;
    sellerPublicKey: string;
    sellerMuxedAddress?: string;
    sellerName?: string;
    sellerEmail?: string;
    amount: number;
    assetCode: string;
    assetIssuer?: string;
    memo: string;
    description?: string;
    lineItems?: Array<{ label: string; quantity: number; unitPrice: number }>;
    customerName?: string;
    customerEmail?: string;
    status:
      | 'PENDING'
      | 'ESCROWED'
      | 'PAID'
      | 'CLAIMABLE'
      | 'REFUNDED'
      | 'PARTIALLY_REFUNDED'
      | 'EXPIRED'
      | 'CANCELLED'
      | 'UNCOLLECTIBLE';
    paymentTxHash?: string;
    batchAnchor?: {
      root: string;
      txHash: string;
      leafIndex: number;
      leafCount: number;
      proof: string[];
    };
    claimableBalanceId?: string;
    claimTxHash?: string;
    claimableReclaimAt?: Date;
    claimableReclaimedAt?: Date;
    payerPublicKey?: string;
    ledger?: number;
    paymentLedger?: number;
    createdAt: Date;
    paidAt?: Date;
    refundTxHash?: string;
    refundedAt?: Date;
    refundLedger?: number;
    refunds?: Array<{
      txHash: string;
      paymentTxHash: string;
      amount: string;
      ledger: number;
      refundedAt: Date;
    }>;
    refundedAmount?: string;
    expiresAt: Date;
    originalExpiresAt?: Date;
    expiryExtended?: boolean;
    payments?: Array<{ txHash: string; amount: string; payerPublicKey: string; ledger: number; paidAt: Date }>;
    receivedAmount?: string;
    anchoringTxHash?: string;
    anchorLedgerKey?: string;
    anchorLiveUntilLedger?: number;
    anchorExpiresAt?: Date;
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
  const network = resolveNetwork(options);
  const dto: InvoiceDTO = {
    id: invoice.id,
    ...(invoice.settlement === 'escrow' ? { settlement: 'escrow' as const } : {}),
    ...(invoice.escrowContractId ? { escrowContractId: invoice.escrowContractId } : {}),
    ...(invoice.tokenContractAddress ? { tokenContractAddress: invoice.tokenContractAddress } : {}),
    ...(invoice.escrowInvoiceKey ? { escrowInvoiceKey: invoice.escrowInvoiceKey } : {}),
    ...(invoice.holdSecs !== undefined ? { holdSecs: invoice.holdSecs } : {}),
    ...(invoice.releaseAfter !== undefined ? { releaseAfter: invoice.releaseAfter } : {}),
    ...(invoice.escrowCreateTxHash ? { escrowCreateTxHash: invoice.escrowCreateTxHash } : {}),
    ...(invoice.fundingTxHash ? { fundingTxHash: invoice.fundingTxHash } : {}),
    ...(invoice.releaseTxHash ? { releaseTxHash: invoice.releaseTxHash } : {}),
    network,
    invoiceKey: invoiceKeyForNetwork(network, invoice.id),
    ...(invoiceNumber ? { invoiceNumber: invoiceNumber.trim() } : {}),
    sellerPublicKey: invoice.sellerPublicKey,
    ...(invoice.sellerMuxedAddress ? { sellerMuxedAddress: invoice.sellerMuxedAddress } : {}),
    amount: invoice.amount,
    lineItems: invoice.lineItems ?? [
      {
        label: invoice.description?.trim() || 'Item',
        quantity: 1,
        unitPrice: invoice.amount,
      },
    ],
    assetCode: invoice.assetCode,
    assetIssuer: invoice.assetIssuer,
    memo: invoice.memo,
    description: invoice.description,
    customerName: invoice.customerName,
    status: invoice.status,
    paymentTxHash: invoice.paymentTxHash,
    batchAnchor: invoice.batchAnchor,
    ...(invoice.claimableBalanceId ? { claimableBalanceId: invoice.claimableBalanceId } : {}),
    ...(invoice.claimTxHash ? { claimTxHash: invoice.claimTxHash } : {}),
    ...(invoice.claimableReclaimAt
      ? { claimableReclaimAt: invoice.claimableReclaimAt.toISOString() }
      : {}),
    ...(invoice.claimableReclaimedAt
      ? { claimableReclaimedAt: invoice.claimableReclaimedAt.toISOString() }
      : {}),
    payerPublicKey: invoice.payerPublicKey,
    ledger: invoice.ledger,
    createdAt: invoice.createdAt.toISOString(),
    paidAt: invoice.paidAt?.toISOString(),
    refundTxHash: invoice.refundTxHash,
    refundedAt: invoice.refundedAt?.toISOString(),
    refundLedger: invoice.refundLedger,
    refunds: (invoice.refunds ?? []).map((refund) => ({
      ...refund,
      refundedAt: refund.refundedAt.toISOString(),
    })),
    refundedAmount: invoice.refundedAmount ?? '0',
    refundReference: getRefundReference(invoice.id),
    expiresAt: invoice.expiresAt.toISOString(),
    originalExpiresAt: originalExpiresAt.toISOString(),
    expiryExtended: invoice.expiryExtended ?? false,
    payments: (invoice.payments ?? []).map((payment) => ({
      ...payment,
      paidAt: payment.paidAt.toISOString(),
    })),
    receivedAmount: invoice.receivedAmount ?? '0',
    remainingAmount: remainingInvoiceAmount(invoice.amount, invoice.receivedAmount),
  };

  // The label belongs to this invoice; it must never become payment identity.
  if (invoice.sellerName?.trim()) dto.sellerName = invoice.sellerName.trim();

  if (options?.includePrivateContacts) {
    if (invoice.sellerEmail) dto.sellerEmail = invoice.sellerEmail;
    if (invoice.customerEmail) dto.customerEmail = invoice.customerEmail;
  }

  // A simulated payment has no valid payment hash and therefore no digest
  // of either kind.
  if (
    invoice.status === 'PAID' &&
    invoice.paymentTxHash &&
    /^[0-9a-fA-F]{64}$/.test(invoice.paymentTxHash) &&
    invoice.payerPublicKey
  ) {
    const proofFields: ProofDigestFields = {
      network: dto.network,
      invoiceId: invoice.id,
      amount: invoice.amount,
      assetCode: invoice.assetCode,
      assetIssuer: invoice.assetIssuer ?? '',
      memo: invoice.memo,
      sellerPublicKey: invoice.sellerPublicKey,
      payerPublicKey: invoice.payerPublicKey,
      paymentTxHash: invoice.paymentTxHash,
    };
    dto.deprecatedLegacyProofCanonical = buildProofCanonicalString(proofFields);
    dto.deprecatedLegacyProofDigest = computeProofDigest(proofFields);

    try {
      const { digest, fields } = buildReceiptDigest(
        invoice,
        passphraseForNetwork(dto.network),
      );
      dto.receiptDigest = digest;
      dto.receiptFields = fields;
    } catch {
      // Missing ledger/payer/issuer: publish no unified digest rather than
      // one over silently defaulted inputs. The deprecated legacy digest
      // above remains for one release.
    }
  }

  if (
    invoice.anchoringTxHash ||
    invoice.anchorLedgerKey ||
    invoice.anchorLiveUntilLedger !== undefined ||
    invoice.anchorExpiresAt
  ) {
    dto.anchor = {
      ...(invoice.anchoringTxHash ? { txHash: invoice.anchoringTxHash } : {}),
      ...(invoice.anchorLedgerKey ? { ledgerKey: invoice.anchorLedgerKey } : {}),
      ...(invoice.anchorLiveUntilLedger !== undefined
        ? { liveUntilLedger: invoice.anchorLiveUntilLedger }
        : {}),
      ...(invoice.anchorExpiresAt
        ? { approximateExpiresAt: new Date(invoice.anchorExpiresAt).toISOString() }
        : {}),
    };
  }

  return dto;
}
