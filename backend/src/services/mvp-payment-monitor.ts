import { assertInvoiceSettleable, EXPIRY_LEDGER_SAFETY_MARGIN_MS, runExpirySweep } from '../utils/invoice-expiry';
import { paymentAssetMatchesInvoice, verifyInvoicePayment } from '../utils/verify-invoice-payment';
import { amountsMatch, formatStroopsDecimal, normalizeStroops } from '../utils/amount-compare';
import { textMemoMatchesInvoice } from '../utils/memo-normalize';
import type { HorizonHealthResult, PaymentRecord } from './stellar.service';
import logger, { runWithLogContext } from '../utils/log';
import { metrics, secondsSince } from '../utils/metrics';

const log = logger.child({ component: 'mvp-payment-monitor' });
const MONITOR = 'mvp';

export interface MvpPaymentStore {
  markExpiredInvoices(): Promise<number> | number;
  getPendingInvoices(): Promise<any[]> | any[];
  getInvoiceByTxHash(txHash: string): Promise<any | null> | any | null;
  markAsPaid(
    invoiceId: string,
    txHash: string,
    payerPublicKey: string,
    ledgerSeq?: number,
    paidAt?: Date,
  ): Promise<any>;
  getAllInvoices?(): Promise<any[]> | any[];
  recordUnmatchedPayment?(data: { sellerPublicKey: string; txHash: string; ledger: number; payerPublicKey: string; assetCode: string; assetIssuer?: string; amount: string; memo?: string; invoiceId?: string; reason: 'overpaid' | 'wrong-asset' | 'late' | 'invoice-closed' | 'unknown-memo' }): Promise<any> | any;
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

  const pending = await store.getPendingInvoices();
  metrics.monitorPending.set({ monitor: MONITOR }, pending.length);
  const allInvoices = await store.getAllInvoices?.() ?? pending;
  const sellers = new Map<string, any[]>();
  for (const invoice of allInvoices) {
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
      if (await store.getInvoiceByTxHash(payment.txHash)) continue;

      if (store.recordUnmatchedPayment && Number.isFinite(payment.ledger) && payment.ledger > 0 && payment.from !== sellerPublicKey) {
        const sellerInvoices = allInvoices.filter((candidate) => candidate.sellerPublicKey === sellerPublicKey);
        const memoMatches = sellerInvoices.filter((candidate) => textMemoMatchesInvoice(payment.memo, payment.memoType ?? 'none', candidate.memo));
        const open = memoMatches.find((candidate) => candidate.status === 'PENDING');
        const closedMatches = memoMatches.filter((candidate) => candidate.status === 'EXPIRED' || candidate.status === 'CANCELLED' || candidate.status === 'UNCOLLECTIBLE' || candidate.status === 'PAID');
        const closed = !open && closedMatches.length === 1 ? closedMatches[0] : undefined;
        const paymentAsset = payment.assetCode;
        const paymentIsNative = payment.assetCode === 'XLM' && !payment.assetIssuer;
        const common = {
          sellerPublicKey, txHash: payment.txHash, ledger: payment.ledger, payerPublicKey: payment.from,
          assetCode: paymentAsset, ...(payment.assetIssuer ? { assetIssuer: payment.assetIssuer } : {}),
          amount: payment.amount, ...(payment.memo ? { memo: payment.memo } : {}),
        };
        if (closed) {
          await store.recordUnmatchedPayment({ ...common, invoiceId: closed.id, reason: closed.status === 'EXPIRED' ? 'late' : 'invoice-closed' });
          continue;
        }
        const candidateResult = open ? verifyInvoicePayment({
          txMemo: payment.memo, txMemoType: payment.memoType ?? 'none', invoiceMemo: open.memo,
          paymentTo: payment.to, invoiceSellerPublicKey: open.sellerPublicKey, paymentSource: payment.from,
          paymentAmount: payment.amount, invoiceAmount: open.amount, paymentAsset, invoiceAssetCode: open.assetCode,
          paymentAssetIssuer: payment.assetIssuer, invoiceAssetIssuer: open.assetIssuer, paymentIsNative,
        }) : undefined;
        // verifyInvoicePayment reports AMOUNT_MISMATCH before it looks at the
        // asset, so an overpayment in the wrong asset must be caught here.
        const openAssetMatches = open ? paymentAssetMatchesInvoice({
          paymentAsset, invoiceAssetCode: open.assetCode, paymentAssetIssuer: payment.assetIssuer,
          invoiceAssetIssuer: open.assetIssuer, paymentIsNative,
        }) : undefined;
        if (open && candidateResult && !candidateResult.ok &&
          (candidateResult.code === 'ASSET_MISMATCH' || (candidateResult.code === 'AMOUNT_MISMATCH' && !openAssetMatches))) {
          await store.recordUnmatchedPayment({ ...common, invoiceId: open.id, reason: 'wrong-asset' });
          continue;
        }
        if (!payment.memo && !open) {
          const candidates = pending.filter((candidate) => candidate.sellerPublicKey === sellerPublicKey &&
            amountsMatch(payment.amount, candidate.amount) && paymentAsset === candidate.assetCode &&
            (payment.assetIssuer ?? undefined) === (candidate.assetIssuer ?? undefined));
          if (candidates.length === 1) await store.recordUnmatchedPayment({ ...common, invoiceId: candidates[0].id, reason: 'unknown-memo' });
        }
      }

      for (const invoice of invoices) {
        if (invoice.status !== 'PENDING') continue;
        if (!assertInvoiceSettleable(invoice, now).ok) continue;
        if (await store.getInvoiceByTxHash(payment.txHash)) continue;
        const invoiceAmountStroops = normalizeStroops(invoice.amount);
        const receivedStroops = normalizeStroops(invoice.receivedAmount ?? 0n);
        const remainingStroops = invoiceAmountStroops > receivedStroops
          ? invoiceAmountStroops - receivedStroops
          : 0n;
        const paymentStroops = normalizeStroops(payment.amount);
        const overpaid = paymentStroops > remainingStroops;
        if (!amountsMatch(payment.amount, invoice.amount) && !overpaid) continue;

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

        // AMOUNT_MISMATCH is returned before the asset is checked, so the
        // overpaid path must verify the asset itself: a larger amount of a
        // different asset never settles an invoice.
        const assetMatches = paymentAssetMatchesInvoice({
          paymentAsset: payment.assetCode,
          invoiceAssetCode: invoice.assetCode,
          paymentAssetIssuer: payment.assetIssuer,
          invoiceAssetIssuer: invoice.assetIssuer,
          paymentIsNative: payment.assetCode === 'XLM' && !payment.assetIssuer,
        });
        if (!assetMatches) continue;
        if (!result.ok && !(overpaid && result.code === 'AMOUNT_MISMATCH')) continue;
        if (!Number.isFinite(payment.ledger) || payment.ledger <= 0) continue;

        await store.markAsPaid(
          invoice.id,
          payment.txHash,
          payment.from,
          payment.ledger,
          payment.createdAt ? new Date(payment.createdAt) : undefined,
        );
        if (overpaid && store.recordUnmatchedPayment) {
          await store.recordUnmatchedPayment({ sellerPublicKey, txHash: payment.txHash, ledger: payment.ledger, payerPublicKey: payment.from, assetCode: payment.assetCode, ...(payment.assetIssuer ? { assetIssuer: payment.assetIssuer } : {}), amount: formatStroopsDecimal(paymentStroops - remainingStroops), ...(payment.memo ? { memo: payment.memo } : {}), invoiceId: invoice.id, reason: 'overpaid' });
        }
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
