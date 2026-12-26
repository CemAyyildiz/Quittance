import {
  toInvoiceDTO,
  type InvoiceDTO,
  type ToInvoiceDTOOptions,
} from './invoice-dto';
import {
  invoicePaidBy,
  payerContribution,
  paymentsForPayer,
  type PayerInvoiceLike,
} from './payer-lookup';
import { formatStroopsDecimal, normalizeStroops } from './amount-compare';

export interface PayerReceiptDTO extends InvoiceDTO {
  payerContribution: string;
}

type ReceiptInvoice = Parameters<typeof toInvoiceDTO>[0] & PayerInvoiceLike;

/**
 * Public invoice DTO scoped to one payer: no contact emails, and only the
 * payments this account made.
 */
export function toPayerReceiptDTO(
  invoice: ReceiptInvoice,
  account: string,
  options?: ToInvoiceDTOOptions,
): PayerReceiptDTO {
  const dto = toInvoiceDTO(invoice, { ...options, includePrivateContacts: false });
  const ownPayments = paymentsForPayer(invoice, account).map((payment) => ({
    txHash: payment.txHash,
    amount: formatStroopsDecimal(normalizeStroops(payment.amount)),
    payerPublicKey: payment.payerPublicKey,
    ledger: payment.ledger,
    paidAt:
      payment.paidAt instanceof Date
        ? payment.paidAt.toISOString()
        : String(payment.paidAt),
  }));

  const latest = ownPayments[ownPayments.length - 1];
  // The invoice-level payment fields and the receipt digest describe the
  // payment that settled the invoice. They belong on this receipt only when
  // this payer made that payment; another payer's key, transaction hash and
  // digest are never shown.
  const settledByPayer =
    invoice.payerPublicKey === account &&
    (ownPayments.length === 0
      ? (invoice.payments ?? []).length === 0
      : ownPayments.some((payment) => payment.txHash === dto.paymentTxHash));
  const {
    paymentTxHash: _settlingTxHash,
    payerPublicKey: _settlingPayer,
    ledger: _settlingLedger,
    paidAt: _settlingPaidAt,
    receiptDigest: _receiptDigest,
    receiptFields: _receiptFields,
    deprecatedLegacyProofDigest: _legacyDigest,
    deprecatedLegacyProofCanonical: _legacyCanonical,
    ...shared
  } = dto;
  const receipt: PayerReceiptDTO = {
    ...(settledByPayer ? dto : shared),
    customerEmail: undefined,
    sellerEmail: undefined,
    payments: ownPayments,
    payerContribution: payerContribution(invoice, account),
    ...(latest && !settledByPayer
      ? {
          paymentTxHash: latest.txHash,
          ledger: latest.ledger,
          paidAt: latest.paidAt,
          payerPublicKey: account,
        }
      : {}),
  };

  return receipt;
}

export function receiptVisibleToPayer(invoice: PayerInvoiceLike, account: string): boolean {
  return invoicePaidBy(invoice, account);
}
