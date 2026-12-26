import { formatStroopsDecimal, normalizeStroops } from './amount-compare';

/** Placeholder written by the simulate-payment endpoint. Never a real wallet. */
export const SIMULATED_PAYER_PUBLIC_KEY =
  'GXXXSIMULATEDPAYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';

export interface PayerPayment {
  txHash: string;
  amount: bigint | string | number;
  payerPublicKey: string;
  ledger: number;
  paidAt: Date | string;
}

export interface PayerInvoiceLike {
  payerPublicKey?: string;
  payments?: PayerPayment[];
  amount: bigint | number | string;
  status?: string;
}

export function isSimulatedPayer(account: string | null | undefined): boolean {
  return (account ?? '').trim() === SIMULATED_PAYER_PUBLIC_KEY;
}

/** True when this account paid any part of the invoice. */
export function invoicePaidBy(
  invoice: PayerInvoiceLike,
  account: string,
): boolean {
  const payer = account.trim();
  if (!payer || isSimulatedPayer(payer)) return false;

  if (
    invoice.payerPublicKey === payer &&
    !isSimulatedPayer(invoice.payerPublicKey)
  ) {
    return true;
  }

  return (invoice.payments ?? []).some(
    (payment) =>
      payment.payerPublicKey === payer && !isSimulatedPayer(payment.payerPublicKey),
  );
}

/** Sum of amounts this account contributed, as a decimal string. */
export function payerContribution(
  invoice: PayerInvoiceLike,
  account: string,
): string {
  const payer = account.trim();
  const payments = invoice.payments ?? [];

  if (payments.length > 0) {
    const total = payments
      .filter((payment) => payment.payerPublicKey === payer)
      .reduce((sum, payment) => sum + normalizeStroops(payment.amount), 0n);
    return formatStroopsDecimal(total);
  }

  if (invoice.payerPublicKey === payer && !isSimulatedPayer(payer)) {
    return formatStroopsDecimal(normalizeStroops(invoice.amount));
  }

  return '0';
}

export function paymentsForPayer(
  invoice: PayerInvoiceLike,
  account: string,
): PayerPayment[] {
  return (invoice.payments ?? []).filter(
    (payment) => payment.payerPublicKey === account,
  );
}

function paymentTime(value: Date | string | undefined): number {
  if (!value) return 0;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : 0;
}

/** Latest payment time used to order a payer's receipts, newest first. */
export function receiptSortTime(invoice: PayerInvoiceLike & { paidAt?: Date; createdAt?: Date }): number {
  const fromPayments = (invoice.payments ?? []).reduce(
    (latest, payment) => Math.max(latest, paymentTime(payment.paidAt)),
    0,
  );
  return Math.max(
    fromPayments,
    paymentTime(invoice.paidAt),
    paymentTime(invoice.createdAt),
  );
}
