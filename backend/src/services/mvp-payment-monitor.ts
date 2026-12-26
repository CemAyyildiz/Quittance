import { assertInvoiceSettleable, EXPIRY_LEDGER_SAFETY_MARGIN_MS, runExpirySweep } from '../utils/invoice-expiry';
import { verifyInvoicePayment } from '../utils/verify-invoice-payment';
import { amountsMatch } from '../utils/amount-compare';
import type { HorizonHealthResult, PaymentRecord } from './stellar.service';
import logger, { runWithLogContext } from '../utils/log';
import { metrics, secondsSince } from '../utils/metrics';

const log = logger.child({ component: 'mvp-payment-monitor' });
const MONITOR = 'mvp';

export interface MvpPaymentStore {
  markExpiredInvoices(): Promise<number> | number;
  getPendingInvoices(): any[];
  getInvoiceByTxHash(txHash: string): Promise<any | null> | any | null;
  markAsPaid(
    invoiceId: string,
    txHash: string,
    payerPublicKey: string,
    ledgerSeq?: number,
    paidAt?: Date,
  ): Promise<any>;
}

export interface MvpPaymentFeed {
  getRecentPayments(publicKey: string, limit?: number): Promise<PaymentRecord[]>;
  checkHorizonHealth?(): Promise<HorizonHealthResult>;
}

export const MVP_PAYMENT_POLL_INTERVAL_MS = 5_000;

/**
 * One monitor pass, instrumented: duration, failures, last-finished time and
 * the pending backlog are exported as metrics, and the pass runs in a
 * `{ job: 'payment-monitor' }` log scope so every line it (and the services it
 * calls) writes is tagged, and settlements are attributed to the monitor.
 * Only the pass is instrumented, not the timer that schedules it, so moving
 * scheduling into a job runner does not lose these metrics.
 */
export async function runMvpPaymentMonitorPass(
  store: MvpPaymentStore,
  feed: MvpPaymentFeed,
  now: number = Date.now(),
  limit: number = 50,
): Promise<void> {
  const start = process.hrtime.bigint();
  try {
    await runWithLogContext({ job: 'payment-monitor' }, () => monitorPass(store, feed, now, limit));
  } catch (error) {
    metrics.monitorPassFailures.inc({ monitor: MONITOR });
    throw error;
  } finally {
    metrics.monitorPassDuration.observe({ monitor: MONITOR }, secondsSince(start));
    metrics.monitorLastPass.set({ monitor: MONITOR }, Date.now() / 1000);
  }
}

async function monitorPass(
  store: MvpPaymentStore,
  feed: MvpPaymentFeed,
  now: number,
  limit: number,
): Promise<void> {
  let expiredBefore: Date | undefined;
  if (feed.checkHorizonHealth) {
    const horizon = await feed.checkHorizonHealth();
    const closedAt = horizon.latestLedgerClosedAt ? Date.parse(horizon.latestLedgerClosedAt) : NaN;
    if (!horizon.reachable || horizon.stale || !Number.isFinite(closedAt)) {
      log.warn('Skipping settlement while Horizon ledger freshness is unknown or stale', {
        reachable: horizon.reachable,
        ledgerAgeSeconds: horizon.latestLedgerAgeSeconds,
        ledgerGap: horizon.ledgerGap,
      });
      return;
    }
    expiredBefore = new Date(closedAt - EXPIRY_LEDGER_SAFETY_MARGIN_MS);
  }
  await runExpirySweep(store, expiredBefore);

  const pending = store.getPendingInvoices();
  metrics.monitorPending.set({ monitor: MONITOR }, pending.length);
  const sellers = new Map<string, any[]>();
  for (const invoice of pending) {
    const settleable = assertInvoiceSettleable(invoice, now);
    if (!settleable.ok) continue;
    const invoices = sellers.get(invoice.sellerPublicKey) ?? [];
    invoices.push(invoice);
    sellers.set(invoice.sellerPublicKey, invoices);
  }

  for (const [sellerPublicKey, invoices] of sellers) {
    let payments: PaymentRecord[];
    try {
      payments = await feed.getRecentPayments(sellerPublicKey, limit);
    } catch (error) {
      log.error('Horizon payment poll failed', { seller: sellerPublicKey, err: error });
      continue;
    }

    for (const payment of payments) {
      if (payment.to !== sellerPublicKey) continue;

      for (const invoice of invoices) {
        if (invoice.status !== 'PENDING') continue;
        if (!assertInvoiceSettleable(invoice, now).ok) continue;
        if (await store.getInvoiceByTxHash(payment.txHash)) continue;
        if (!amountsMatch(payment.amount, invoice.amount)) continue;

        const result = verifyInvoicePayment({
          txMemo: payment.memo,
          // Horizon always reports a memo type; a record without one cannot
          // prove its memo is text, so it is treated as no memo at all.
          txMemoType: payment.memoType ?? 'none',
          invoiceMemo: invoice.memo,
          paymentTo: payment.to,
          invoiceSellerPublicKey: invoice.sellerPublicKey,
          paymentSource: payment.from,
          paymentAmount: payment.amount,
          invoiceAmount: invoice.amount,
          paymentAsset: payment.assetCode,
          invoiceAssetCode: invoice.assetCode,
          paymentAssetIssuer: payment.assetIssuer,
          invoiceAssetIssuer: invoice.assetIssuer,
          paymentIsNative: payment.assetCode === 'XLM' && !payment.assetIssuer,
        });

        if (!result.ok) continue;
        if (!Number.isFinite(payment.ledger) || payment.ledger <= 0) continue;

        await store.markAsPaid(
          invoice.id,
          payment.txHash,
          payment.from,
          payment.ledger,
          payment.createdAt ? new Date(payment.createdAt) : undefined,
        );
        // Lag = time from the payment landing on-chain to this confirmation.
        const createdAtMs = payment.createdAt ? Date.parse(payment.createdAt) : NaN;
        if (Number.isFinite(createdAtMs)) {
          metrics.monitorLag.observe({ monitor: MONITOR }, Math.max(0, (Date.now() - createdAtMs) / 1000));
        }
        log.info('Payment auto-confirmed', {
          invoiceId: invoice.id,
          txHash: payment.txHash,
          payer: payment.from,
        });
      }
    }
  }
}

export function startMvpPaymentMonitor(
  store: MvpPaymentStore,
  feed: MvpPaymentFeed,
  intervalMs: number = MVP_PAYMENT_POLL_INTERVAL_MS,
): () => void {
  void runMvpPaymentMonitorPass(store, feed);
  const timer = setInterval(() => {
    void runMvpPaymentMonitorPass(store, feed);
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
