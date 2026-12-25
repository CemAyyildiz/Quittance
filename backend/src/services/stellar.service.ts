import * as StellarSdk from '@stellar/stellar-sdk';
import { server, NETWORK_PASSPHRASE, getSellerKeypair, STELLAR_HORIZON_URL } from '../config/stellar';
import { VerifyErrorCode } from '../utils/verify-errors';
import logger from '../utils/log';
import { metrics, observeUpstream, secondsSince } from '../utils/metrics';
import { getConfig } from '../config/env';
import { BoundedMap } from '../utils/bounded-map';
import type { AccountAuthState } from './auth.service';

const log = logger.child({ component: 'stellar' });

/**
 * Time one Horizon request. `operation` names the Horizon endpoint, never an
 * account or hash, so the metric labels stay bounded. (This codebase makes no
 * Soroban RPC calls yet; `observeUpstream('soroban_rpc', ...)` is ready for them.)
 */
const horizon = <T>(operation: string, fn: () => Promise<T>): Promise<T> =>
  observeUpstream('horizon', operation, fn);

/** Result of checking a seller account before creating an invoice. */
export type SellerAssetReadiness =
  | { ok: true }
  | { ok: false; reason: 'no-trustline'; warning: string };

/** The seller account has never been funded (Horizon 404). */
export class UnfundedAccountError extends Error {
  constructor(public readonly publicKey: string) {
    super(`Seller account ${publicKey} is not funded on the Stellar network`);
    this.name = 'UnfundedAccountError';
  }
}

/** Horizon could not be reached; nothing should be created. */
export class HorizonUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('Horizon is unavailable; cannot check the seller account');
    this.name = 'HorizonUnavailableError';
    this.cause = cause;
  }
}

/**
 * Decide whether a set of Horizon balances includes an exact (code, issuer)
 * trustline. Kept pure so the wrong-issuer and missing-line cases are directly
 * testable without a network round trip.
 */
export function sellerAssetReadinessFromBalances(
  balances: Array<Record<string, any>>,
  assetCode: string,
  assetIssuer?: string,
): SellerAssetReadiness {
  if (assetCode === 'XLM') {
    return { ok: true }; // native XLM only needs an existing account
  }

  const hasTrustline = balances.some(
    (balance) =>
      balance.asset_type !== 'native' &&
      balance.asset_code === assetCode &&
      balance.asset_issuer === assetIssuer,
  );

  if (hasTrustline) {
    return { ok: true };
  }

  return {
    ok: false,
    reason: 'no-trustline',
    warning:
      `The seller account has no trustline for ${assetCode}` +
      (assetIssuer ? ` issued by ${assetIssuer}` : '') +
      `. Add this asset in Freighter before sharing an ${assetCode} invoice.`,
  };
}

export interface PaymentRecord {
  id: string;
  txHash: string;
  from: string;
  to: string;
  amount: string;
  assetCode: string;
  assetIssuer?: string;
  memo?: string;
  memoType?: string;
  ledger: number;
  createdAt: string;
}

/** Result of a short Horizon reachability probe used by /health/detail. */
export interface HorizonHealthResult {
  reachable: boolean;
  latestLedger?: number;
  coreLatestLedger?: number;
  historyLatestLedger?: number;
  ledgerGap?: number;
  latestLedgerClosedAt?: string;
  latestLedgerAgeSeconds?: number;
  stale?: boolean;
}

/** Default probe timeout — slow Horizon must become 503, not a hung request. */
const HORIZON_HEALTH_TIMEOUT_MS = 3000;
const HORIZON_HEALTH_CACHE_MS = 5000;

/** Brief per-account cache so repeated sign-ins do not multiply Horizon traffic. */
const ACCOUNT_AUTH_CACHE_TTL_MS = 15_000;
const ACCOUNT_AUTH_CACHE_MAX = 10_000;

class StellarService {
  private healthCache?: { checkedAt: number; result: HorizonHealthResult };
  private healthProbe?: Promise<HorizonHealthResult>;
  private readonly accountAuthCache = new BoundedMap<string, AccountAuthState>(
    ACCOUNT_AUTH_CACHE_MAX, ACCOUNT_AUTH_CACHE_TTL_MS,
  );

  /** Drop cached signer lookups. Used by tests and after a known ledger change. */
  clearAccountAuthCache(): void {
    this.accountAuthCache.clear();
  }

  /**
   * Load the account's signers and medium threshold for seller authentication.
   *
   * A 404 means the account is not on the ledger yet (`exists: false`). Any
   * other Horizon failure is `HorizonUnavailableError` so callers never treat
   * an outage as an unfunded account.
   */
  async loadAccountAuthState(publicKey: string): Promise<AccountAuthState> {
    const cached = this.accountAuthCache.get(publicKey);
    if (cached) return cached;

    let state: AccountAuthState;
    try {
      const account = await horizon('loadAccount', () => server.loadAccount(publicKey));
      state = {
        exists: true,
        medThreshold: Number(account.thresholds?.med_threshold ?? 0),
        signers: (account.signers ?? []).map((signer) => ({
          key: signer.key,
          weight: Number(signer.weight ?? 0),
          type: String(signer.type ?? ''),
        })),
      };
    } catch (error: any) {
      // Only a real 404 means unfunded; anything else must not fall back to
      // the master key.
      const status = error?.response?.status ?? error?.status;
      if (status === 404 || error?.name === 'NotFoundError') {
        state = { exists: false, medThreshold: 0, signers: [] };
      } else {
        throw new HorizonUnavailableError(error);
      }
    }

    this.accountAuthCache.set(publicKey, state);
    return state;
  }

  /**
   * Probe Horizon with a short timeout via the root endpoint.
   * Returns the latest ledger sequence on success; never throws.
   */
  async checkHorizonHealth(
    timeoutMs: number = HORIZON_HEALTH_TIMEOUT_MS,
    refresh = false,
  ): Promise<HorizonHealthResult> {
    const now = Date.now();
    if (!refresh && this.healthCache && now - this.healthCache.checkedAt < HORIZON_HEALTH_CACHE_MS) {
      return this.withLedgerAge(this.healthCache.result, now);
    }
    if (this.healthProbe) return this.healthProbe;
    this.healthProbe = this.probeHorizonHealth(timeoutMs).then((result) => {
      this.healthCache = { checkedAt: Date.now(), result };
      return result;
    }).finally(() => { this.healthProbe = undefined; });
    return this.healthProbe;
  }

  private withLedgerAge(result: HorizonHealthResult, now: number): HorizonHealthResult {
    if (!result.reachable || !result.latestLedgerClosedAt) return result;
    const closedAt = Date.parse(result.latestLedgerClosedAt);
    if (!Number.isFinite(closedAt)) return { ...result, stale: true };
    const latestLedgerAgeSeconds = Math.max(0, Math.floor((now - closedAt) / 1000));
    return {
      ...result,
      latestLedgerAgeSeconds,
      stale: latestLedgerAgeSeconds > getConfig().horizonMaxLedgerAgeSeconds,
    };
  }

  private async probeHorizonHealth(timeoutMs: number): Promise<HorizonHealthResult> {
    const baseUrl = STELLAR_HORIZON_URL.replace(/\/$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const start = process.hrtime.bigint();
    // This probe never throws, so it records its own outcome instead of using observeUpstream.
    const record = (ok: boolean) => {
      metrics.upstreamDuration.observe({ upstream: 'horizon', operation: 'health', outcome: ok ? 'ok' : 'error' }, secondsSince(start));
      if (!ok) metrics.upstreamFailures.inc({ upstream: 'horizon', operation: 'health' });
    };

    try {
      const response = await fetch(`${baseUrl}/`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

      if (!response.ok) {
        record(false);
        return { reachable: false };
      }

      const body = (await response.json()) as {
        history_latest_ledger?: number;
        core_latest_ledger?: number;
        history_latest_ledger_closed_at?: string;
        core_latest_ledger_closed_at?: string;
      };

      const historyLatestLedger = Number(body.history_latest_ledger);
      const coreLatestLedger = Number(body.core_latest_ledger);
      const latestLedger = Number.isFinite(historyLatestLedger) && historyLatestLedger > 0
        ? historyLatestLedger : coreLatestLedger;
      const latestLedgerClosedAt = body.history_latest_ledger_closed_at ?? body.core_latest_ledger_closed_at;

      if (!Number.isFinite(latestLedger) || latestLedger <= 0) {
        record(false);
        return { reachable: false };
      }

      record(true);
      return this.withLedgerAge({
        reachable: true,
        latestLedger,
        ...(Number.isFinite(coreLatestLedger) ? { coreLatestLedger } : {}),
        ...(Number.isFinite(historyLatestLedger) ? { historyLatestLedger } : {}),
        ...(Number.isFinite(coreLatestLedger) && Number.isFinite(historyLatestLedger)
          ? { ledgerGap: Math.max(0, coreLatestLedger - historyLatestLedger) } : {}),
        ...(latestLedgerClosedAt ? { latestLedgerClosedAt } : {}),
        stale: true,
      }, Date.now());
    } catch {
      record(false);
      return { reachable: false };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Refresh cached ledger freshness on a timer; module import stays inert. */
  startHorizonFreshnessTracker(intervalMs = HORIZON_HEALTH_CACHE_MS): () => void {
    void this.checkHorizonHealth(HORIZON_HEALTH_TIMEOUT_MS, true);
    const timer = setInterval(() => { void this.checkHorizonHealth(HORIZON_HEALTH_TIMEOUT_MS, true); }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /**
   * Load account details from Stellar network
   */
  async loadAccount(publicKey: string): Promise<StellarSdk.Horizon.AccountResponse> {
    try {
      return await horizon('loadAccount', () => server.loadAccount(publicKey));
    } catch (error: any) {
      log.error('Error loading account', { account: publicKey, err: error });
      throw new Error(`Account not found or network error: ${error.message}`);
    }
  }

  /**
   * Check the seller account on Horizon before an invoice is created.
   *
   * - Native XLM only requires the account to exist (and be funded).
   * - A credit asset requires a trustline for the exact (code, issuer) pair;
   *   a same-code/different-issuer line does not count.
   * - An unfunded account is a hard error, not a warning.
   * - A Horizon outage is surfaced as `HorizonUnavailableError` (HTTP 503).
   */
  async checkSellerAccountForAsset(
    publicKey: string,
    assetCode: string,
    assetIssuer?: string,
  ): Promise<SellerAssetReadiness> {
    let account: StellarSdk.Horizon.AccountResponse;
    try {
      account = await horizon('loadAccount', () => server.loadAccount(publicKey));
    } catch (error: any) {
      const status = error?.response?.status ?? error?.status;
      const notFound =
        status === 404 || /not\s*found|not_found/i.test(String(error?.message ?? ''));
      if (notFound) {
        throw new UnfundedAccountError(publicKey);
      }
      throw new HorizonUnavailableError(error);
    }

    return sellerAssetReadinessFromBalances(
      account.balances as Array<Record<string, any>>,
      assetCode,
      assetIssuer,
    );
  }

  // Alias used by callers that prefer the shorter name.
  checkSellerAssetReadiness = this.checkSellerAccountForAsset;

  /**
   * Get account balance
   */
  async getBalance(publicKey: string): Promise<Array<{ assetCode: string; balance: string }>> {
    const account = await this.loadAccount(publicKey);
    return account.balances.map((balance: any) => ({
      assetCode: balance.asset_type === 'native' ? 'XLM' : balance.asset_code,
      balance: balance.balance,
    }));
  }

  /**
   * Verify a payment transaction
   */
  async verifyPayment(txHash: string, expectedMemo: string, expectedAmount: string): Promise<boolean> {
    try {
      const transaction = await horizon('getTransaction', () => server.transactions().transaction(txHash).call());
      
      // Check memo
      if (transaction.memo !== expectedMemo) {
        log.info('Memo mismatch', { expected: expectedMemo, actual: transaction.memo });
        return false;
      }

      // Get operations
      const operations = await horizon('getOperations', () => server.operations().forTransaction(txHash).call());
      
      // Find payment operation
      const paymentOp = operations.records.find(
        (op: any) => op.type === 'payment' && op.amount === expectedAmount
      );

      return !!paymentOp;
    } catch (error: any) {
      log.error('Payment verification error', { err: error });
      return false;
    }
  }

  /**
   * Get transaction details
   */
  async getTransaction(txHash: string): Promise<any> {
    try {
      const transaction = await horizon('getTransaction', () => server.transactions().transaction(txHash).call());
      const operations = await horizon('getOperations', () => server.operations().forTransaction(txHash).call());
      
      return {
        transaction: { ...transaction, ledger_sequence: transaction.ledger_attr },
        operations: operations.records,
      };
    } catch (error: any) {
      log.error('Error fetching transaction', { err: error });
      throw error;
    }
  }

  /**
   * Stream payments for a specific account
   */
  streamPayments(
    publicKey: string,
    onPayment: (payment: PaymentRecord) => void,
    onError?: (error: Error) => void
  ) {
    log.info('Starting payment stream', { account: publicKey });

    const closeHandler = server
      .payments()
      .forAccount(publicKey)
      .cursor('now')
      .stream({
        onmessage: async (record: any) => {
          try {
            if (record.type === 'payment' && record.to === publicKey) {
              // Get transaction to retrieve memo
              const transaction = await horizon('getTransaction', () =>
                server.transactions().transaction(record.transaction_hash).call(),
              );

              const payment: PaymentRecord = {
                id: record.id,
                txHash: record.transaction_hash,
                from: record.from,
                to: record.to,
                amount: record.amount,
                assetCode: record.asset_type === 'native' ? 'XLM' : (record.asset_code ?? 'UNKNOWN'),
                assetIssuer: record.asset_issuer,
                memo: transaction.memo || undefined,
                memoType: transaction.memo_type || undefined,
                ledger: Number(record.ledger ?? 0),
                createdAt: record.created_at,
              };

              log.info('Payment received', { txHash: payment.txHash, amount: payment.amount, assetCode: payment.assetCode });
              onPayment(payment);
            }
          } catch (error: any) {
            log.error('Error processing payment', { err: error });
            if (onError) onError(error);
          }
        },
        onerror: (error: any) => {
          metrics.upstreamFailures.inc({ upstream: 'horizon', operation: 'streamPayments' });
          log.error('Payment stream error', { err: error });
          if (onError) onError(error);
        },
      });

    return closeHandler;
  }

  /**
   * Get recent payments for an account
   */
  async getRecentPayments(publicKey: string, limit: number = 10): Promise<PaymentRecord[]> {
    try {
      const payments = await horizon('getPayments', () =>
        server.payments().forAccount(publicKey).order('desc').limit(limit).call(),
      );

      const paymentRecords: PaymentRecord[] = [];

      for (const record of payments.records) {
        if (record.type === 'payment') {
          const transaction = await horizon('getTransaction', () =>
            server.transactions().transaction(record.transaction_hash).call(),
          );

          paymentRecords.push({
            id: record.id,
            txHash: record.transaction_hash,
            from: record.from,
            to: record.to,
            amount: record.amount,
            assetCode: record.asset_type === 'native' ? 'XLM' : (record.asset_code ?? 'UNKNOWN'),
            assetIssuer: record.asset_issuer,
            memo: transaction.memo || undefined,
            memoType: transaction.memo_type || undefined,
            ledger: Number(
              (transaction as unknown as { ledger_sequence?: unknown; ledger_attr?: unknown }).ledger_sequence ??
              (transaction as unknown as { ledger_attr?: unknown }).ledger_attr ??
              (record as unknown as { ledger_attr?: unknown }).ledger_attr ??
              (record as unknown as { ledger?: unknown }).ledger ??
              0
            ),
            createdAt: record.created_at,
          });
        }
      }

      return paymentRecords;
    } catch (error: any) {
      log.error('Error fetching recent payments', { err: error });
      throw new Error(`Failed to fetch payments: ${error.message}`);
    }
  }

  /**
   * Create and submit a payment transaction
   */
  async sendPayment(
    destination: string,
    amount: string,
    memo: string,
    assetCode: string = 'XLM',
    assetIssuer?: string
  ): Promise<string> {
    try {
      const sourceKeypair = getSellerKeypair();
      const sourceAccount = await this.loadAccount(sourceKeypair.publicKey());

      const asset = assetCode === 'XLM'
        ? StellarSdk.Asset.native()
        : new StellarSdk.Asset(assetCode, assetIssuer!);

      const transaction = new StellarSdk.TransactionBuilder(sourceAccount, {
        fee: StellarSdk.BASE_FEE,
        networkPassphrase: NETWORK_PASSPHRASE,
      })
        .addOperation(
          StellarSdk.Operation.payment({
            destination,
            asset,
            amount,
          })
        )
        .addMemo(StellarSdk.Memo.text(memo))
        .setTimeout(180)
        .build();

      transaction.sign(sourceKeypair);

      const result = await horizon('submitTransaction', () => server.submitTransaction(transaction));
      log.info('Payment sent', { txHash: result.hash });
      return result.hash;
    } catch (error: any) {
      log.error('Error sending payment', { err: error });
      throw new Error(`Payment failed: ${error.message}`);
    }
  }
}

export default new StellarService();

