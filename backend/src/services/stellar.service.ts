import * as StellarSdk from '@stellar/stellar-sdk';
import { server, NETWORK_PASSPHRASE, getSellerKeypair, STELLAR_HORIZON_URL } from '../config/stellar';
import { VerifyErrorCode } from '../utils/verify-errors';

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

/** Horizon rejected a paging cursor because it predates the node's retained history (HTTP 410). */
export class CursorBeforeHistoryError extends Error {
  public readonly code = 'BEFORE_HISTORY' as const;
  public readonly status = 410 as const;

  constructor(
    public readonly account: string,
    public readonly cursor: string,
    cause?: unknown,
  ) {
    super(`Cursor ${cursor} for account ${account} is older than Horizon retained history`);
    this.name = 'CursorBeforeHistoryError';
    this.cause = cause;
  }
}

export function isBeforeHistoryError(error: unknown): boolean {
  if (error instanceof CursorBeforeHistoryError) return true;
  if (!error || typeof error !== 'object') return false;
  const err = error as Record<string, any>;
  const status = err.response?.status ?? err.status;
  if (status === 410) return true;
  const type = String(err.response?.data?.type ?? err.data?.type ?? err.code ?? '');
  const message = String(err.message ?? '');
  return /before_history|before history|410/i.test(`${type} ${message}`);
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
  /** Horizon paging token for cursor resumption. */
  pagingToken?: string;
  /** Horizon operation type (e.g. 'payment', 'path_payment_strict_receive', 'create_account'). */
  type?: string;
  txHash: string;
  from: string;
  to: string;
  toMuxed?: string;
  toMuxedId?: string;
  amount: string;
  assetCode: string;
  assetIssuer?: string;
  memo?: string;
  memoType?: string;
  ledger: number;
  createdAt: string;
  /** Whether the parent transaction succeeded on ledger. */
  successful?: boolean;
}

export interface PaymentPage {
  records: PaymentRecord[];
  /** Paging token of the final record in the Horizon page (even if non-payment operations were filtered or kept). */
  lastPagingToken?: string;
  /** True when Horizon returned a full page and more records may exist after `lastPagingToken`. */
  hasMore: boolean;
}

export interface PaymentPageOptions {
  cursor?: string;
  limit?: number;
  order?: 'asc' | 'desc';
}

export interface StreamAccountPaymentsOptions {
  cursor?: string;
  onRecord: (record: PaymentRecord) => void | Promise<void>;
  onError?: (error: Error) => void;
}

function getEmbeddedTransaction(record: any): Record<string, any> | undefined {
  if (record && typeof record.transaction === 'object' && record.transaction !== null) {
    return record.transaction;
  }
  if (record?._embedded && typeof record._embedded.transaction === 'object' && record._embedded.transaction !== null) {
    return record._embedded.transaction;
  }
  return undefined;
}

/**
 * Convert one raw Horizon payment/operation record (with `join=transactions`)
 * into a `PaymentRecord` without issuing any secondary Horizon HTTP request.
 */
export function mapHorizonPaymentRecord(record: any): PaymentRecord {
  const embeddedTx = getEmbeddedTransaction(record);
  const isNative = record.asset_type === 'native';
  const ledger = Number(
    embeddedTx?.ledger ??
    embeddedTx?.ledger_attr ??
    record.ledger_attr ??
    record.ledger ??
    0,
  );
  const successful =
    embeddedTx?.successful !== undefined
      ? Boolean(embeddedTx.successful)
      : record.transaction_successful !== undefined
        ? Boolean(record.transaction_successful)
        : true;

  return {
    id: String(record.id ?? ''),
    pagingToken: record.paging_token ? String(record.paging_token) : undefined,
    type: record.type ? String(record.type) : undefined,
    txHash: String(record.transaction_hash ?? embeddedTx?.hash ?? ''),
    from: String(record.from ?? record.source_account ?? ''),
    to: String(record.to ?? ''),
    toMuxed: record.to_muxed ? String(record.to_muxed) : undefined,
    toMuxedId:
      record.to_muxed_id !== undefined && record.to_muxed_id !== null
        ? String(record.to_muxed_id)
        : undefined,
    amount: String(record.amount ?? '0'),
    assetCode: isNative ? 'XLM' : String(record.asset_code ?? 'UNKNOWN'),
    assetIssuer: isNative ? undefined : (record.asset_issuer ? String(record.asset_issuer) : undefined),
    memo: embeddedTx?.memo !== undefined && embeddedTx?.memo !== null ? String(embeddedTx.memo) : undefined,
    memoType:
      embeddedTx?.memo_type !== undefined && embeddedTx?.memo_type !== null
        ? String(embeddedTx.memo_type)
        : undefined,
    ledger,
    createdAt: String(record.created_at ?? embeddedTx?.created_at ?? ''),
    successful,
  };
}

/** Result of a short Horizon reachability probe used by /health/detail. */
export interface HorizonHealthResult {
  reachable: boolean;
  latestLedger?: number;
}

/** Default probe timeout — slow Horizon must become 503, not a hung request. */
const HORIZON_HEALTH_TIMEOUT_MS = 3000;

class StellarService {
  /**
   * Probe Horizon with a short timeout via the root endpoint.
   * Returns the latest ledger sequence on success; never throws.
   */
  async checkHorizonHealth(
    timeoutMs: number = HORIZON_HEALTH_TIMEOUT_MS
  ): Promise<HorizonHealthResult> {
    const baseUrl = STELLAR_HORIZON_URL.replace(/\/$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(`${baseUrl}/`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

      if (!response.ok) {
        return { reachable: false };
      }

      const body = (await response.json()) as {
        history_latest_ledger?: number;
        core_latest_ledger?: number;
      };

      const latestLedger = Number(
        body.history_latest_ledger ?? body.core_latest_ledger
      );

      if (!Number.isFinite(latestLedger) || latestLedger <= 0) {
        return { reachable: false };
      }

      return { reachable: true, latestLedger };
    } catch {
      return { reachable: false };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Load account details from Stellar network
   */
  async loadAccount(publicKey: string): Promise<StellarSdk.Horizon.AccountResponse> {
    try {
      return await server.loadAccount(publicKey);
    } catch (error: any) {
      console.error(`Error loading account ${publicKey}:`, error);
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
      account = await server.loadAccount(publicKey);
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
      const transaction = await server.transactions().transaction(txHash).call();
      
      // Check memo
      if (transaction.memo !== expectedMemo) {
        console.log('Memo mismatch:', { expected: expectedMemo, actual: transaction.memo });
        return false;
      }

      // Get operations
      const operations = await server.operations().forTransaction(txHash).call();
      
      // Find payment operation
      const paymentOp = operations.records.find(
        (op: any) => op.type === 'payment' && op.amount === expectedAmount
      );

      return !!paymentOp;
    } catch (error: any) {
      console.error('Payment verification error:', error);
      return false;
    }
  }

  /**
   * Get transaction details
   */
  async getTransaction(txHash: string): Promise<any> {
    try {
      const transaction = await server.transactions().transaction(txHash).call();
      const operations = await server.operations().forTransaction(txHash).call();
      
      return {
        transaction,
        operations: operations.records,
      };
    } catch (error: any) {
      console.error('Error fetching transaction:', error);
      throw error;
    }
  }

  /**
   * Fetch one cursor-paginated page of account payments with parent transactions
   * embedded (`join=transactions`), avoiding per-record transaction requests.
   */
  async getPaymentsPage(
    publicKey: string,
    options: PaymentPageOptions = {},
  ): Promise<PaymentPage> {
    const limit = Math.min(Math.max(options.limit ?? 200, 1), 200);
    const order = options.order ?? 'asc';
    const cursor = options.cursor;

    try {
      let builder = server
        .payments()
        .forAccount(publicKey)
        .join('transactions')
        .order(order)
        .limit(limit);

      if (cursor !== undefined) {
        builder = builder.cursor(cursor);
      }

      const response = await builder.call();
      const rawRecords = Array.isArray(response.records) ? response.records : [];
      const records = rawRecords.map((raw: any) => mapHorizonPaymentRecord(raw));
      const lastRaw = rawRecords[rawRecords.length - 1] as any;
      const lastPagingToken = lastRaw?.paging_token ? String(lastRaw.paging_token) : undefined;

      return {
        records,
        lastPagingToken,
        hasMore: rawRecords.length >= limit,
      };
    } catch (error: any) {
      if (cursor !== undefined && isBeforeHistoryError(error)) {
        throw new CursorBeforeHistoryError(publicKey, cursor, error);
      }
      throw error;
    }
  }

  /**
   * Derive an initial Horizon paging token for a newly watched account from its
   * oldest pending invoice's creation time, never from `now`.
   *
   * Pages backward in descending order until finding the newest operation at or
   * before `since` so forward ingestion from that token never misses payments
   * sent after the invoice was created. Returns `'0'` if no earlier operation
   * exists in Horizon history.
   */
  async findInitialCursor(
    publicKey: string,
    since: Date,
    maxPages: number = 10,
    pageLimit: number = 200,
  ): Promise<string> {
    const sinceMs = since.getTime();
    let cursor: string | undefined;

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      const page = await this.getPaymentsPage(publicKey, {
        cursor,
        limit: pageLimit,
        order: 'desc',
      });

      if (page.records.length === 0) {
        return '0';
      }

      for (const record of page.records) {
        const recordMs = Date.parse(record.createdAt);
        if (Number.isFinite(recordMs) && recordMs <= sinceMs && record.pagingToken) {
          return record.pagingToken;
        }
      }

      if (!page.hasMore || !page.lastPagingToken) {
        return '0';
      }
      cursor = page.lastPagingToken;
    }

    // Account has more than maxPages * pageLimit operations since `since`:
    // start from the oldest token we reached so we catch up forward safely.
    return cursor ?? '0';
  }

  /**
   * Stream account payments forward from a persisted paging token with parent
   * transactions embedded (`join=transactions`).
   */
  streamAccountPayments(
    publicKey: string,
    options: StreamAccountPaymentsOptions,
  ): () => void {
    let builder = server
      .payments()
      .forAccount(publicKey)
      .join('transactions');

    if (options.cursor !== undefined) {
      builder = builder.cursor(options.cursor);
    }

    const closeHandler = builder.stream({
      onmessage: (rawRecord: any) => {
        try {
          const payment = mapHorizonPaymentRecord(rawRecord);
          void Promise.resolve(options.onRecord(payment)).catch((error: any) => {
            options.onError?.(error instanceof Error ? error : new Error(String(error)));
          });
        } catch (error: any) {
          options.onError?.(error instanceof Error ? error : new Error(String(error)));
        }
      },
      onerror: (error: any) => {
        const err =
          options.cursor !== undefined && isBeforeHistoryError(error)
            ? new CursorBeforeHistoryError(publicKey, options.cursor, error)
            : error instanceof Error
              ? error
              : new Error(String(error ?? 'Payment stream error'));
        options.onError?.(err);
      },
    });

    return closeHandler;
  }

  /**
   * Stream payments for a specific account (legacy helper; prefers embedded transactions).
   */
  streamPayments(
    publicKey: string,
    onPayment: (payment: PaymentRecord) => void,
    onError?: (error: Error) => void,
    cursor: string = 'now',
  ) {
    console.log(`🔄 Starting payment stream for account: ${publicKey}`);

    return this.streamAccountPayments(publicKey, {
      cursor,
      onRecord: (payment) => {
        if (payment.type === 'payment' && payment.to === publicKey) {
          console.log('📥 Payment received:', payment);
          onPayment(payment);
        }
      },
      onError: (error) => {
        console.error('❌ Payment stream error:', error);
        if (onError) onError(error);
      },
    });
  }

  /**
   * Get recent payments for an account (uses join=transactions to avoid N+1 transaction calls).
   */
  async getRecentPayments(publicKey: string, limit: number = 10): Promise<PaymentRecord[]> {
    try {
      const page = await this.getPaymentsPage(publicKey, {
        limit,
        order: 'desc',
      });

      return page.records.filter((record) => record.type === 'payment');
    } catch (error: any) {
      console.error('Error fetching recent payments:', error);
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

      const result = await server.submitTransaction(transaction);
      console.log('✅ Payment sent:', result.hash);
      return result.hash;
    } catch (error: any) {
      console.error('Error sending payment:', error);
      throw new Error(`Payment failed: ${error.message}`);
    }
  }
}

export default new StellarService();

