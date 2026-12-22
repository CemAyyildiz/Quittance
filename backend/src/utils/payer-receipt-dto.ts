import {
  buildProofCanonicalString,
  computeProofDigest,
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
    amount: payment.amount,
    payerPublicKey: payment.payerPublicKey,
    ledger: payment.ledger,
    paidAt:
      payment.paidAt instanceof Date
        ? payment.paidAt.toISOString()
        : String(payment.paidAt),
  }));

  const latest = ownPayments[ownPayments.length - 1];
  const receipt: PayerReceiptDTO = {
    ...dto,
    customerEmail: undefined,
    sellerEmail: undefined,
    payments: ownPayments,
    payerContribution: payerContribution(invoice, account),
    ...(latest
      ? {
          paymentTxHash: latest.txHash,
          ledger: latest.ledger,
          paidAt: latest.paidAt,
          payerPublicKey: account,
        }
      : {}),
  };

  // The invoice-level digest is built from the payment that settled the invoice.
  // A receipt must prove this payer's own payment, not another payer's.
  if (
    latest &&
    (invoice.status === 'PAID' || invoice.status === 'REFUNDED')
  ) {
    const proofFields = {
      network: options?.network || process.env.STELLAR_NETWORK || 'TESTNET',
      invoiceId: invoice.id,
      amount: invoice.amount,
      assetCode: invoice.assetCode,
      assetIssuer: invoice.assetIssuer ?? '',
      memo: invoice.memo,
      sellerPublicKey: invoice.sellerPublicKey,
      payerPublicKey: account,
      paymentTxHash: latest.txHash,
    };
    receipt.proofCanonical = buildProofCanonicalString(proofFields);
    receipt.proofDigest = computeProofDigest(proofFields);
  }

  return receipt;
}

export function receiptVisibleToPayer(invoice: PayerInvoiceLike, account: string): boolean {
  return invoicePaidBy(invoice, account);
}
