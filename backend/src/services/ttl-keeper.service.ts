/**
 * Soroban anchor TTL keeper and on-demand archive restorer (issue #1238).
 *
 * Persistent contract entries written by `contracts/quittance_receipt_hash`
 * archive once their TTL lapses. This service tracks each anchored invoice's
 * ledger key and `liveUntilLedgerSeq`, extends expiring entries in batches
 * (covering multiple keys in one read-only footprint), restores archived
 * entries (and the contract instance entry when archived) before extending,
 * enforces per-run and per-day spending caps, and exposes an on-demand restore
 * path for the public verify flow.
 *
 * Uses a dedicated low-privilege key (`KEEPER_SECRET_KEY`) that only pays
 * transaction fees; the keeper is completely inert when the key is absent.
 */
import * as StellarSdk from '@stellar/stellar-sdk';
import { getConfig } from '../config/env';
import { NETWORK_PASSPHRASE, server as horizonServer } from '../config/stellar';
import { amountToStroops } from '../utils/amount-compare';
import logger, { errorFields } from '../utils/log';
import type { Invoice } from '../storage/memory-storage';
import { getStorage } from '../storage/storage-factory';

/** Approximate Stellar ledger close time (matches 17,280 ledgers/day in anchor.rs). */
export const LEDGER_CLOSE_SECONDS = 5;
/** Minimum native balance kept on the keeper account (2 base reserves = 1 XLM). */
export const KEEPER_MIN_BALANCE_STROOPS = 10_000_000n;
/** Maximum keys requested in a single Soroban RPC getLedgerEntries call. */
const RPC_GET_ENTRIES_CHUNK = 50;
const MAX_RECORDED_SUBMISSIONS = 200;
const DEFAULT_RPC_URL = 'https://soroban-testnet.stellar.org';
const DEFAULT_POLL_ATTEMPTS = 15;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_BASE_FEE_STROOPS = 100n;
export const DEFAULT_HEALTH_CACHE_TTL_MS = 60_000;
const MAX_CHARGED_TX_HASHES = 2_000;

export type LedgerEntryState = 'missing' | 'archived' | 'live';

/**
 * Classify a persistent Soroban ledger entry returned by `getLedgerEntries`:
 * - `missing`: RPC did not return the key (entry never existed on chain).
 * - `archived`: RPC returned the entry, and its TTL is absent or <= latestLedger.
 * - `live`: RPC returned the entry with `liveUntilLedgerSeq > latestLedger`.
 */
export function classifyLedgerEntry(
  entry: LedgerEntryInfo | undefined,
  latestLedger: number,
): LedgerEntryState {
  if (!entry) return 'missing';
  if (entry.liveUntilLedgerSeq === undefined || entry.liveUntilLedgerSeq <= latestLedger) {
    return 'archived';
  }
  return 'live';
}

export type KeeperStopReason =
  | 'completed'
  | 'keeper_disabled'
  | 'already_running'
  | 'keeper_unfunded'
  | 'keeper_low_balance'
  | 'run_budget_reached'
  | 'daily_budget_reached'
  | 'rpc_error';

export interface LedgerEntryInfo {
  key: string;
  xdr?: string;
  lastModifiedLedgerSeq?: number;
  liveUntilLedgerSeq?: number;
}

export interface GetLedgerEntriesResult {
  latestLedger: number;
  entries: LedgerEntryInfo[];
}

export interface KeeperAccountInfo {
  accountId: string;
  sequence: string;
  balanceStroops: bigint;
}

export type SimulateTxResult =
  | {
      ok: true;
      minResourceFee: bigint;
      transactionDataXdr?: string;
    }
  | {
      ok: false;
      error: string;
    };

export interface SendTxResult {
  status: 'PENDING' | 'DUPLICATE' | 'TRY_AGAIN_LATER' | 'ERROR';
  hash: string;
  errorResultXdr?: string;
}

export interface GetTxResult {
  status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
  ledger?: number;
}

/** Injectable Soroban RPC + account surface so unit tests can use a fake client. */
export interface TtlKeeperRpcClient {
  getLedgerEntries(keys: string[]): Promise<GetLedgerEntriesResult>;
  getAccount(publicKey: string): Promise<KeeperAccountInfo | null>;
  simulateTransaction(tx: StellarSdk.Transaction): Promise<SimulateTxResult>;
  sendTransaction(tx: StellarSdk.Transaction): Promise<SendTxResult>;
  getTransaction(hash: string): Promise<GetTxResult>;
}

/** Minimal invoice store surface used by the keeper. */
export interface TtlKeeperInvoiceStore {
  getAnchoredInvoices(): Promise<Invoice[]>;
  updateAnchorTtl(
    invoiceId: string,
    ttl: {
      anchorLedgerKey?: string;
      anchorLiveUntilLedger?: number;
      anchorExpiresAt?: Date;
    },
  ): Promise<Invoice | undefined>;
}

export interface KeeperSubmissionRecord {
  txHash: string;
  operation: 'restore' | 'extend';
  invoiceIds: string[];
  keysCount: number;
  feeStroops: string;
  status: 'success' | 'failed';
  error?: string;
  at: string;
}

export interface KeeperPassResult {
  skipped: boolean;
  reason: KeeperStopReason;
  latestLedger?: number;
  scanned: number;
  restored: number;
  extended: number;
  skippedThirdParty: number;
  skippedMissing: number;
  failedBatches: number;
  spentStroops: string;
  submissions: KeeperSubmissionRecord[];
}

export interface RestoreAnchorResult {
  status: 'restored' | 'already_live';
  invoiceId: string;
  ledgerKey: string;
  liveUntilLedger: number;
  approximateExpiresAt: string;
  restoreTxHash?: string;
  extendTxHash?: string;
}

export interface KeeperHealthSnapshot {
  enabled: boolean;
  accountPublicKey: string | null;
  balanceXlm: string | null;
  nextExpiryLedger: number | null;
  nextExpiryApproximateAt: string | null;
  dailySpentStroops: string;
  dailyBudgetStroops: string;
  lastRunAt: string | null;
  lastStopReason: KeeperStopReason | null;
}

export class TtlKeeperError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TtlKeeperError';
  }
}

export interface TtlKeeperOptions {
  rpc?: TtlKeeperRpcClient;
  store?: TtlKeeperInvoiceStore;
  contractId?: string;
  keeperSecretKey?: string;
  networkPassphrase?: string;
  marginLedgers?: number;
  extendToLedgers?: number;
  batchSize?: number;
  runBudgetStroops?: bigint;
  dailyBudgetStroops?: bigint;
  onDemandWindowMs?: number;
  healthCacheTtlMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  pollAttempts?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

/**
 * Derive the persistent Soroban LedgerKey for `DataKey::Anchor(seller, invoice_id)`.
 * Must match `contracts/quittance_receipt_hash/src/anchor.rs`.
 */
export function buildAnchorLedgerKey(
  contractId: string,
  sellerPublicKey: string,
  invoiceId: string,
): StellarSdk.xdr.LedgerKey {
  const dataKey = StellarSdk.xdr.ScVal.scvVec([
    StellarSdk.xdr.ScVal.scvSymbol('Anchor'),
    new StellarSdk.Address(sellerPublicKey).toScVal(),
    StellarSdk.nativeToScVal(invoiceId, { type: 'string' }),
  ]);
  return StellarSdk.xdr.LedgerKey.contractData(
    new StellarSdk.xdr.LedgerKeyContractData({
      contract: new StellarSdk.Address(contractId).toScAddress(),
      key: dataKey,
      durability: StellarSdk.xdr.ContractDataDurability.persistent(),
    }),
  );
}

/** Base64 XDR of an anchor's persistent LedgerKey. */
export function buildAnchorLedgerKeyXdr(
  contractId: string,
  sellerPublicKey: string,
  invoiceId: string,
): string {
  return buildAnchorLedgerKey(contractId, sellerPublicKey, invoiceId).toXDR('base64');
}

/** Persistent LedgerKey for the contract instance itself. */
export function buildContractInstanceLedgerKey(contractId: string): StellarSdk.xdr.LedgerKey {
  return StellarSdk.xdr.LedgerKey.contractData(
    new StellarSdk.xdr.LedgerKeyContractData({
      contract: new StellarSdk.Address(contractId).toScAddress(),
      key: StellarSdk.xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: StellarSdk.xdr.ContractDataDurability.persistent(),
    }),
  );
}

/** Estimate the wall-clock expiry timestamp for a `liveUntilLedgerSeq`. */
export function estimateExpiryDate(
  liveUntilLedger: number,
  latestLedger: number,
  nowMs: number = Date.now(),
): Date {
  const deltaLedgers = liveUntilLedger - latestLedger;
  return new Date(nowMs + deltaLedgers * LEDGER_CLOSE_SECONDS * 1_000);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function utcDateKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function formatStroopsAsXlm(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/** Default JSON-RPC client speaking to `SOROBAN_RPC_URL` and Horizon for account state. */
export class DefaultTtlKeeperRpcClient implements TtlKeeperRpcClient {
  constructor(private readonly rpcUrl?: string) {}

  private url(): string {
    return this.rpcUrl || getConfig().sorobanRpcUrl || DEFAULT_RPC_URL;
  }

  private async rpcCall<T>(method: string, params: unknown): Promise<T> {
    const response = await fetch(this.url(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!response.ok) {
      throw new Error(`Soroban RPC ${method} failed with HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { result?: T; error?: { message?: string } };
    if (payload.error) {
      throw new Error(payload.error.message || `Soroban RPC ${method} returned an error`);
    }
    return payload.result as T;
  }

  async getLedgerEntries(keys: string[]): Promise<GetLedgerEntriesResult> {
    if (keys.length === 0) {
      return { latestLedger: 0, entries: [] };
    }
    const result = await this.rpcCall<{
      latestLedger?: number;
      entries?: Array<{
        key: string;
        xdr?: string;
        lastModifiedLedgerSeq?: number;
        liveUntilLedgerSeq?: number;
      }> | null;
    }>('getLedgerEntries', { keys });
    return {
      latestLedger: Number(result?.latestLedger ?? 0),
      entries: Array.isArray(result?.entries) ? result.entries : [],
    };
  }

  async getAccount(publicKey: string): Promise<KeeperAccountInfo | null> {
    try {
      const account = await horizonServer.loadAccount(publicKey);
      const native = account.balances.find((b) => b.asset_type === 'native');
      const balance = native ? amountToStroops(native.balance) : 0n;
      const selling =
        native && 'selling_liabilities' in native && native.selling_liabilities
          ? amountToStroops(native.selling_liabilities)
          : 0n;
      return {
        accountId: account.accountId(),
        sequence: account.sequenceNumber(),
        balanceStroops: balance > selling ? balance - selling : 0n,
      };
    } catch (error: any) {
      const status = error?.response?.status ?? error?.status;
      if (status === 404 || error?.message?.includes('Not Found')) {
        return null;
      }
      throw error;
    }
  }

  async simulateTransaction(tx: StellarSdk.Transaction): Promise<SimulateTxResult> {
    const result = await this.rpcCall<{
      error?: string;
      minResourceFee?: string;
      transactionData?: string;
    }>('simulateTransaction', { transaction: tx.toXDR() });
    if (result?.error) {
      return { ok: false, error: result.error };
    }
    return {
      ok: true,
      minResourceFee: BigInt(result?.minResourceFee ?? '0'),
      transactionDataXdr: result?.transactionData,
    };
  }

  async sendTransaction(tx: StellarSdk.Transaction): Promise<SendTxResult> {
    const result = await this.rpcCall<{
      status: SendTxResult['status'];
      hash?: string;
      errorResultXdr?: string;
    }>('sendTransaction', { transaction: tx.toXDR() });
    return {
      status: result.status,
      hash: result.hash || tx.hash().toString('hex'),
      errorResultXdr: result.errorResultXdr,
    };
  }

  async getTransaction(hash: string): Promise<GetTxResult> {
    const result = await this.rpcCall<{
      status: GetTxResult['status'];
      ledger?: number;
    }>('getTransaction', { hash });
    return {
      status: result.status,
      ledger: result.ledger,
    };
  }
}

interface TrackedAnchor {
  invoice: Invoice;
  ledgerKey: StellarSdk.xdr.LedgerKey;
  ledgerKeyXdr: string;
  liveUntilLedger?: number;
}

interface CachedHealthData {
  cachedAtMs: number;
  enabled: boolean;
  accountPublicKey: string | null;
  balanceXlm: string | null;
  nextExpiryLedger: number | null;
  nextExpiryApproximateAt: string | null;
}

export class TtlKeeper {
  private readonly rpc: TtlKeeperRpcClient;
  private readonly storeProvider: () => TtlKeeperInvoiceStore;
  private readonly explicitContractId?: string;
  private readonly explicitSecretKey?: string;
  private readonly networkPassphrase: string;
  private readonly explicitMarginLedgers?: number;
  private readonly explicitExtendToLedgers?: number;
  private readonly explicitBatchSize?: number;
  private readonly explicitRunBudgetStroops?: bigint;
  private readonly explicitDailyBudgetStroops?: bigint;
  private readonly explicitOnDemandWindowMs?: number;
  private readonly healthCacheTtlMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly pollAttempts: number;
  private readonly pollIntervalMs: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly nowFn: () => number;

  private inFlight = false;
  private dailySpentDay = '';
  private dailySpentStroops = 0n;
  private readonly chargedTxHashes = new Set<string>();
  private onDemandWindowStartMs = 0;
  private readonly onDemandRunSpent = { value: 0n };
  private healthCache: CachedHealthData | null = null;
  private healthRefreshInFlight: {
    key: string;
    promise: Promise<CachedHealthData>;
  } | null = null;
  private lastRunAt: string | null = null;
  private lastStopReason: KeeperStopReason | null = null;
  private readonly submissions: KeeperSubmissionRecord[] = [];

  constructor(options: TtlKeeperOptions = {}) {
    this.rpc = options.rpc ?? new DefaultTtlKeeperRpcClient();
    this.storeProvider = options.store
      ? () => options.store!
      : () => ({
          async getAnchoredInvoices() {
            const storage = await getStorage();
            const invoices = await storage.getAllInvoices();
            return invoices.filter((invoice) => Boolean(invoice.anchoringTxHash));
          },
          async updateAnchorTtl(invoiceId, ttl) {
            const storage = await getStorage();
            return storage.updateInvoice(invoiceId, ttl);
          },
        });
    this.explicitContractId = options.contractId;
    this.explicitSecretKey = options.keeperSecretKey;
    this.networkPassphrase = options.networkPassphrase ?? NETWORK_PASSPHRASE;
    this.explicitMarginLedgers = options.marginLedgers;
    this.explicitExtendToLedgers = options.extendToLedgers;
    this.explicitBatchSize = options.batchSize;
    this.explicitRunBudgetStroops = options.runBudgetStroops;
    this.explicitDailyBudgetStroops = options.dailyBudgetStroops;
    this.explicitOnDemandWindowMs = options.onDemandWindowMs;
    this.healthCacheTtlMs = options.healthCacheTtlMs ?? DEFAULT_HEALTH_CACHE_TTL_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.pollAttempts = options.pollAttempts ?? DEFAULT_POLL_ATTEMPTS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.sleepFn = options.sleep ?? defaultSleep;
    this.nowFn = options.now ?? Date.now;
  }

  private secretKey(): string | undefined {
    return this.explicitSecretKey ?? getConfig().keeperSecretKey;
  }

  private contractId(): string | undefined {
    return this.explicitContractId ?? getConfig().anchorContractId;
  }

  private marginLedgers(): number {
    return this.explicitMarginLedgers ?? getConfig().keeperMarginLedgers;
  }

  private extendToLedgers(): number {
    return this.explicitExtendToLedgers ?? getConfig().keeperExtendToLedgers;
  }

  private batchSize(): number {
    return this.explicitBatchSize ?? getConfig().keeperBatchSize;
  }

  private runBudgetStroops(): bigint {
    return this.explicitRunBudgetStroops ?? BigInt(getConfig().keeperRunBudgetStroops);
  }

  private dailyBudgetStroops(): bigint {
    return this.explicitDailyBudgetStroops ?? BigInt(getConfig().keeperDailyBudgetStroops);
  }

  private onDemandWindowMs(): number {
    return this.explicitOnDemandWindowMs ?? getConfig().keeperIntervalMs;
  }

  /** Clear cached keeper health snapshot (used after mutations and in tests). */
  clearHealthCache(): void {
    this.healthCache = null;
    this.healthRefreshInFlight = null;
  }

  isEnabled(): boolean {
    return Boolean(this.secretKey() && this.contractId());
  }

  getKeeperPublicKey(): string | null {
    const secret = this.secretKey();
    if (!secret) return null;
    try {
      return StellarSdk.Keypair.fromSecret(secret).publicKey();
    } catch {
      return null;
    }
  }

  getSubmissions(): readonly KeeperSubmissionRecord[] {
    return [...this.submissions];
  }

  private resetDailyIfRolledOver(): void {
    const today = utcDateKey(this.nowFn());
    if (this.dailySpentDay !== today) {
      this.dailySpentDay = today;
      this.dailySpentStroops = 0n;
      this.chargedTxHashes.clear();
    }
  }

  private resetOnDemandWindowIfExpired(): void {
    const now = this.nowFn();
    if (
      this.onDemandWindowStartMs === 0 ||
      now - this.onDemandWindowStartMs >= this.onDemandWindowMs()
    ) {
      this.onDemandWindowStartMs = now;
      this.onDemandRunSpent.value = 0n;
    }
  }

  private rememberChargedTxHash(txHash: string): void {
    this.chargedTxHashes.add(txHash);
    if (this.chargedTxHashes.size > MAX_CHARGED_TX_HASHES) {
      const oldest = this.chargedTxHashes.values().next().value;
      if (oldest !== undefined) {
        this.chargedTxHashes.delete(oldest);
      }
    }
  }

  private recordSubmission(record: KeeperSubmissionRecord): void {
    this.submissions.push(record);
    if (this.submissions.length > MAX_RECORDED_SUBMISSIONS) {
      this.submissions.splice(0, this.submissions.length - MAX_RECORDED_SUBMISSIONS);
    }
  }

  /** Fetch ledger entries in bounded chunks to handle thousands of anchors. */
  private async fetchEntriesMap(keys: string[]): Promise<{
    latestLedger: number;
    entriesByKey: Map<string, LedgerEntryInfo>;
  }> {
    let latestLedger = 0;
    const entriesByKey = new Map<string, LedgerEntryInfo>();
    for (const part of chunk(keys, RPC_GET_ENTRIES_CHUNK)) {
      const res = await this.rpc.getLedgerEntries(part);
      if (res.latestLedger > latestLedger) {
        latestLedger = res.latestLedger;
      }
      for (const entry of res.entries) {
        entriesByKey.set(entry.key, entry);
      }
    }
    return { latestLedger, entriesByKey };
  }

  private buildTransaction(
    account: KeeperAccountInfo,
    operation: 'restore' | 'extend',
    keys: StellarSdk.xdr.LedgerKey[],
    feeStroops: bigint,
    sorobanDataXdr?: string,
  ): StellarSdk.Transaction {
    const stellarAccount = new StellarSdk.Account(account.accountId, account.sequence);
    const builder = new StellarSdk.TransactionBuilder(stellarAccount, {
      fee: feeStroops.toString(),
      networkPassphrase: this.networkPassphrase,
    });

    if (operation === 'restore') {
      builder.addOperation(StellarSdk.Operation.restoreFootprint({}));
    } else {
      builder.addOperation(
        StellarSdk.Operation.extendFootprintTtl({ extendTo: this.extendToLedgers() }),
      );
    }

    const sorobanData = sorobanDataXdr
      ? StellarSdk.xdr.SorobanTransactionData.fromXDR(sorobanDataXdr, 'base64')
      : operation === 'restore'
        ? new StellarSdk.SorobanDataBuilder().setReadWrite(keys).build()
        : new StellarSdk.SorobanDataBuilder().setReadOnly(keys).build();

    return builder.setSorobanData(sorobanData).setTimeout(60).build();
  }

  private async submitWithRetry(params: {
    signer: StellarSdk.Keypair;
    operation: 'restore' | 'extend';
    keys: StellarSdk.xdr.LedgerKey[];
    invoiceIds: string[];
    runSpent: { value: bigint };
    availableBalance: { value: bigint };
    signal?: AbortSignal;
  }): Promise<
    | { ok: true; txHash: string; feeStroops: bigint; ledger?: number; record: KeeperSubmissionRecord }
    | { ok: false; stopReason?: KeeperStopReason; error: string; record?: KeeperSubmissionRecord }
  > {
    const { signer, operation, keys, invoiceIds, runSpent, availableBalance, signal } = params;
    let lastError = 'Unknown submission error';
    let lastRecord: KeeperSubmissionRecord | undefined;

    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      if (signal?.aborted) {
        return { ok: false, error: 'Aborted' };
      }

      if (attempt > 0) {
        const delayMs = this.retryBaseDelayMs * 2 ** (attempt - 1);
        await this.sleepFn(delayMs, signal);
      }

      const account = await this.rpc.getAccount(signer.publicKey());
      if (!account) {
        logger.warn('TTL keeper stopped: keeper account is unfunded', {
          keeperAccount: signer.publicKey(),
        });
        return { ok: false, stopReason: 'keeper_unfunded', error: 'Keeper account is unfunded' };
      }
      const freshAvailable =
        account.balanceStroops > KEEPER_MIN_BALANCE_STROOPS
          ? account.balanceStroops - KEEPER_MIN_BALANCE_STROOPS
          : 0n;
      availableBalance.value = freshAvailable;

      const draftTx = this.buildTransaction(account, operation, keys, DEFAULT_BASE_FEE_STROOPS);
      const sim = await this.rpc.simulateTransaction(draftTx);
      if (!sim.ok) {
        lastError = `Simulation failed: ${sim.error}`;
        logger.warn('TTL keeper simulation failed', {
          operation,
          attempt: attempt + 1,
          error: sim.error,
        });
        continue;
      }

      const totalFee = DEFAULT_BASE_FEE_STROOPS + sim.minResourceFee;
      this.resetDailyIfRolledOver();

      if (this.dailySpentStroops + totalFee > this.dailyBudgetStroops()) {
        logger.warn('TTL keeper stopped: daily budget cap reached', {
          operation,
          dailySpentStroops: this.dailySpentStroops.toString(),
          txFeeStroops: totalFee.toString(),
          dailyBudgetStroops: this.dailyBudgetStroops().toString(),
        });
        return { ok: false, stopReason: 'daily_budget_reached', error: 'Daily budget reached' };
      }

      if (runSpent.value + totalFee > this.runBudgetStroops()) {
        logger.warn('TTL keeper stopped: per-run budget cap reached', {
          operation,
          runSpentStroops: runSpent.value.toString(),
          txFeeStroops: totalFee.toString(),
          runBudgetStroops: this.runBudgetStroops().toString(),
        });
        return { ok: false, stopReason: 'run_budget_reached', error: 'Per-run budget reached' };
      }

      if (totalFee > availableBalance.value) {
        logger.warn('TTL keeper stopped: insufficient keeper account balance', {
          operation,
          availableStroops: availableBalance.value.toString(),
          txFeeStroops: totalFee.toString(),
        });
        return { ok: false, stopReason: 'keeper_low_balance', error: 'Insufficient keeper balance' };
      }

      const preparedTx = this.buildTransaction(
        account,
        operation,
        keys,
        totalFee,
        sim.transactionDataXdr,
      );
      preparedTx.sign(signer);

      // Reserve budget before submitting so concurrent calls cannot race past
      // caps and submitted transactions that later fail or time out on chain
      // still count against both per-run and daily budgets.
      const preparedTxHash = preparedTx.hash().toString('hex');
      const chargedThisAttempt = !this.chargedTxHashes.has(preparedTxHash);
      if (chargedThisAttempt) {
        runSpent.value += totalFee;
        this.dailySpentStroops += totalFee;
        availableBalance.value =
          availableBalance.value > totalFee ? availableBalance.value - totalFee : 0n;
        this.rememberChargedTxHash(preparedTxHash);
      }

      let sendRes: SendTxResult;
      try {
        sendRes = await this.rpc.sendTransaction(preparedTx);
      } catch (err) {
        lastError = errorFields(err).error;
        logger.warn('TTL keeper sendTransaction threw', {
          operation,
          attempt: attempt + 1,
          ...errorFields(err),
        });
        continue;
      }

      const txHash = sendRes.hash || preparedTxHash;
      if (sendRes.status === 'ERROR' || sendRes.status === 'TRY_AGAIN_LATER') {
        // RPC rejected the transaction before consensus submission (0 fee charged).
        if (chargedThisAttempt) {
          runSpent.value = runSpent.value > totalFee ? runSpent.value - totalFee : 0n;
          this.dailySpentStroops =
            this.dailySpentStroops > totalFee ? this.dailySpentStroops - totalFee : 0n;
          availableBalance.value += totalFee;
          this.chargedTxHashes.delete(preparedTxHash);
        }
        lastError = `RPC sendTransaction returned ${sendRes.status}`;
        lastRecord = {
          txHash,
          operation,
          invoiceIds,
          keysCount: keys.length,
          feeStroops: totalFee.toString(),
          status: 'failed',
          error: lastError,
          at: new Date(this.nowFn()).toISOString(),
        };
        this.recordSubmission(lastRecord);
        logger.warn('TTL keeper batch submission rejected; will retry', {
          operation,
          txHash,
          status: sendRes.status,
          attempt: attempt + 1,
        });
        continue;
      }

      // Poll for confirmation
      let confirmedLedger: number | undefined;
      let txOutcome: 'SUCCESS' | 'FAILED' | 'TIMEOUT' = 'TIMEOUT';
      for (let poll = 0; poll < this.pollAttempts; poll++) {
        const statusRes = await this.rpc.getTransaction(txHash);
        if (statusRes.status === 'SUCCESS') {
          txOutcome = 'SUCCESS';
          confirmedLedger = statusRes.ledger;
          break;
        }
        if (statusRes.status === 'FAILED') {
          txOutcome = 'FAILED';
          break;
        }
        if (poll + 1 < this.pollAttempts) {
          await this.sleepFn(this.pollIntervalMs, signal);
        }
      }

      if (txOutcome === 'SUCCESS') {
        const record: KeeperSubmissionRecord = {
          txHash,
          operation,
          invoiceIds,
          keysCount: keys.length,
          feeStroops: totalFee.toString(),
          status: 'success',
          at: new Date(this.nowFn()).toISOString(),
        };
        this.recordSubmission(record);
        logger.info('TTL keeper transaction confirmed', {
          operation,
          txHash,
          entryCount: keys.length,
          feeStroops: totalFee.toString(),
        });
        return { ok: true, txHash, feeStroops: totalFee, ledger: confirmedLedger, record };
      }

      lastError = txOutcome === 'FAILED' ? 'Transaction failed on chain' : 'Transaction confirmation timed out';
      lastRecord = {
        txHash,
        operation,
        invoiceIds,
        keysCount: keys.length,
        feeStroops: totalFee.toString(),
        status: 'failed',
        error: lastError,
        at: new Date(this.nowFn()).toISOString(),
      };
      this.recordSubmission(lastRecord);
      logger.warn('TTL keeper transaction did not succeed; will retry', {
        operation,
        txHash,
        outcome: txOutcome,
        attempt: attempt + 1,
      });
    }

    return { ok: false, error: lastError, record: lastRecord };
  }

  /**
   * Run one non-overlapping keeper pass:
   * 1. Scan all anchored invoices + contract instance entry via Soroban RPC.
   * 2. Persist observed `anchorLedgerKey`, `anchorLiveUntilLedger`, `anchorExpiresAt`.
   * 3. Restore archived entries (including contract instance if archived).
   * 4. Extend entries within `marginLedgers` of expiry in batches.
   */
  async runPass(signal?: AbortSignal): Promise<KeeperPassResult> {
    const empty = (reason: KeeperStopReason, skipped: boolean): KeeperPassResult => ({
      skipped,
      reason,
      scanned: 0,
      restored: 0,
      extended: 0,
      skippedThirdParty: 0,
      skippedMissing: 0,
      failedBatches: 0,
      spentStroops: '0',
      submissions: [],
    });

    if (!this.isEnabled()) {
      this.lastStopReason = 'keeper_disabled';
      return empty('keeper_disabled', true);
    }

    if (this.inFlight) {
      return empty('already_running', true);
    }

    this.inFlight = true;
    const runSubmissions: KeeperSubmissionRecord[] = [];
    const runSpent = { value: 0n };
    let restoredCount = 0;
    let extendedCount = 0;
    let skippedThirdParty = 0;
    let skippedMissing = 0;
    let failedBatches = 0;
    let stopReason: KeeperStopReason = 'completed';
    let latestLedger = 0;
    let scanned = 0;

    try {
      this.resetDailyIfRolledOver();
      this.lastRunAt = new Date(this.nowFn()).toISOString();

      const contractId = this.contractId()!;
      const signer = StellarSdk.Keypair.fromSecret(this.secretKey()!);
      const store = this.storeProvider();

      const invoices = await store.getAnchoredInvoices();
      scanned = invoices.length;

      const instanceKey = buildContractInstanceLedgerKey(contractId);
      const instanceKeyXdr = instanceKey.toXDR('base64');

      const tracked: TrackedAnchor[] = [];
      for (const invoice of invoices) {
        try {
          const ledgerKey = buildAnchorLedgerKey(contractId, invoice.sellerPublicKey, invoice.id);
          const ledgerKeyXdr = ledgerKey.toXDR('base64');
          tracked.push({ invoice, ledgerKey, ledgerKeyXdr });
        } catch (err) {
          logger.warn('Skipping malformed anchor key during keeper scan', {
            invoiceId: invoice.id,
            ...errorFields(err),
          });
        }
      }

      const allKeyXdrs = [instanceKeyXdr, ...tracked.map((t) => t.ledgerKeyXdr)];
      const scan = await this.fetchEntriesMap(allKeyXdrs);
      latestLedger = scan.latestLedger;

      // Determine instance entry state (distinguishing missing from archived)
      const instanceEntry = scan.entriesByKey.get(instanceKeyXdr);
      const instanceState = classifyLedgerEntry(instanceEntry, latestLedger);
      if (instanceState === 'missing') {
        logger.warn('TTL keeper scan: contract instance entry missing on chain; skipping instance restore', {
          contractId,
        });
      }
      const instanceArchived = instanceState === 'archived';
      const instanceExpiring =
        instanceState === 'live' &&
        instanceEntry!.liveUntilLedgerSeq! - latestLedger <= this.marginLedgers();

      const archivedItems: TrackedAnchor[] = [];
      const expiringItems: TrackedAnchor[] = [];

      for (const item of tracked) {
        const entry = scan.entriesByKey.get(item.ledgerKeyXdr);
        const state = classifyLedgerEntry(entry, latestLedger);
        if (state === 'missing') {
          skippedMissing += 1;
          logger.warn('TTL keeper scan: anchor entry missing on chain; skipping restore', {
            invoiceId: item.invoice.id,
            ledgerKey: item.ledgerKeyXdr,
          });
          continue;
        }
        const liveUntil = entry?.liveUntilLedgerSeq;
        if (state === 'archived') {
          archivedItems.push(item);
          await store.updateAnchorTtl(item.invoice.id, {
            anchorLedgerKey: item.ledgerKeyXdr,
            ...(liveUntil !== undefined
              ? {
                  anchorLiveUntilLedger: liveUntil,
                  anchorExpiresAt: estimateExpiryDate(liveUntil, latestLedger, this.nowFn()),
                }
              : {}),
          });
        } else {
          item.liveUntilLedger = liveUntil!;
          await store.updateAnchorTtl(item.invoice.id, {
            anchorLedgerKey: item.ledgerKeyXdr,
            anchorLiveUntilLedger: liveUntil!,
            anchorExpiresAt: estimateExpiryDate(liveUntil!, latestLedger, this.nowFn()),
          });
          if (liveUntil! - latestLedger <= this.marginLedgers()) {
            expiringItems.push(item);
          }
        }
      }

      const nothingToDo =
        !instanceArchived &&
        !instanceExpiring &&
        archivedItems.length === 0 &&
        expiringItems.length === 0;
      if (nothingToDo) {
        this.lastStopReason = 'completed';
        return {
          skipped: false,
          reason: 'completed',
          latestLedger,
          scanned,
          restored: 0,
          extended: 0,
          skippedThirdParty: 0,
          skippedMissing,
          failedBatches: 0,
          spentStroops: '0',
          submissions: [],
        };
      }

      // Check keeper account funding before building any transaction
      const keeperAccount = await this.rpc.getAccount(signer.publicKey());
      if (!keeperAccount) {
        stopReason = 'keeper_unfunded';
        logger.warn('TTL keeper stopped: keeper account is unfunded', {
          keeperAccount: signer.publicKey(),
        });
        this.lastStopReason = stopReason;
        return {
          skipped: false,
          reason: stopReason,
          latestLedger,
          scanned,
          restored: 0,
          extended: 0,
          skippedThirdParty: 0,
          skippedMissing,
          failedBatches: 0,
          spentStroops: '0',
          submissions: [],
        };
      }

      const availableBalance = {
        value:
          keeperAccount.balanceStroops > KEEPER_MIN_BALANCE_STROOPS
            ? keeperAccount.balanceStroops - KEEPER_MIN_BALANCE_STROOPS
            : 0n,
      };
      if (availableBalance.value <= 0n) {
        stopReason = 'keeper_low_balance';
        logger.warn('TTL keeper stopped: keeper account balance below reserve floor', {
          keeperAccount: signer.publicKey(),
          balanceStroops: keeperAccount.balanceStroops.toString(),
        });
        this.lastStopReason = stopReason;
        return {
          skipped: false,
          reason: stopReason,
          latestLedger,
          scanned,
          restored: 0,
          extended: 0,
          skippedThirdParty: 0,
          skippedMissing,
          failedBatches: 0,
          spentStroops: '0',
          submissions: [],
        };
      }

      const batchSize = this.batchSize();
      const restoredToExtend: TrackedAnchor[] = [];
      let needInstanceExtend = instanceExpiring;

      // 1. Restore archived contract instance first if archived (alone or with first batch)
      if (instanceArchived && archivedItems.length === 0) {
        const res = await this.submitWithRetry({
          signer,
          operation: 'restore',
          keys: [instanceKey],
          invoiceIds: [],
          runSpent,
          availableBalance,
          signal,
        });
        if (res.record) runSubmissions.push(res.record);
        if (!res.ok) {
          if (res.stopReason) {
            stopReason = res.stopReason;
            this.lastStopReason = stopReason;
            return {
              skipped: false,
              reason: stopReason,
              latestLedger,
              scanned,
              restored: restoredCount,
              extended: extendedCount,
              skippedThirdParty,
              skippedMissing,
              failedBatches,
              spentStroops: runSpent.value.toString(),
              submissions: runSubmissions,
            };
          }
          failedBatches += 1;
        } else {
          needInstanceExtend = true;
        }
      }

      // 2. Restore archived anchor entries in batches (including contract instance on first batch if archived)
      let instancePendingRestore = instanceArchived && archivedItems.length > 0;
      for (const batch of chunk(archivedItems, batchSize)) {
        const keys: StellarSdk.xdr.LedgerKey[] = [];
        if (instancePendingRestore) {
          keys.push(instanceKey);
        }
        for (const item of batch) {
          keys.push(item.ledgerKey);
        }

        const res = await this.submitWithRetry({
          signer,
          operation: 'restore',
          keys,
          invoiceIds: batch.map((b) => b.invoice.id),
          runSpent,
          availableBalance,
          signal,
        });
        if (res.record) runSubmissions.push(res.record);
        if (!res.ok) {
          if (res.stopReason) {
            stopReason = res.stopReason;
            break;
          }
          failedBatches += 1;
          continue;
        }
        if (instancePendingRestore) {
          instancePendingRestore = false;
          needInstanceExtend = true;
        }
        restoredCount += batch.length;
        restoredToExtend.push(...batch);
      }

      // 3. Extend expiring and newly restored entries in batches
      if (stopReason === 'completed') {
        const extendQueue = [...expiringItems, ...restoredToExtend];
        let includeInstanceInExtend = needInstanceExtend;

        if (extendQueue.length === 0 && includeInstanceInExtend) {
          const res = await this.submitWithRetry({
            signer,
            operation: 'extend',
            keys: [instanceKey],
            invoiceIds: [],
            runSpent,
            availableBalance,
            signal,
          });
          if (res.record) runSubmissions.push(res.record);
          if (!res.ok) {
            if (res.stopReason) stopReason = res.stopReason;
            else failedBatches += 1;
          }
          includeInstanceInExtend = false;
        }

        for (const batch of chunk(extendQueue, batchSize)) {
          // Re-check before submitting to skip entries already extended by a third party.
          const recheck = await this.fetchEntriesMap(batch.map((b) => b.ledgerKeyXdr));
          const checkLedger = recheck.latestLedger || latestLedger;
          const stillNeeded: TrackedAnchor[] = [];
          for (const item of batch) {
            const fresh = recheck.entriesByKey.get(item.ledgerKeyXdr);
            if (
              fresh?.liveUntilLedgerSeq !== undefined &&
              fresh.liveUntilLedgerSeq - checkLedger > this.marginLedgers()
            ) {
              skippedThirdParty += 1;
              await store.updateAnchorTtl(item.invoice.id, {
                anchorLedgerKey: item.ledgerKeyXdr,
                anchorLiveUntilLedger: fresh.liveUntilLedgerSeq,
                anchorExpiresAt: estimateExpiryDate(fresh.liveUntilLedgerSeq, checkLedger, this.nowFn()),
              });
              continue;
            }
            stillNeeded.push(item);
          }

          if (stillNeeded.length === 0 && !includeInstanceInExtend) {
            continue;
          }

          const keys: StellarSdk.xdr.LedgerKey[] = [];
          if (includeInstanceInExtend) {
            keys.push(instanceKey);
          }
          for (const item of stillNeeded) {
            keys.push(item.ledgerKey);
          }

          const res = await this.submitWithRetry({
            signer,
            operation: 'extend',
            keys,
            invoiceIds: stillNeeded.map((b) => b.invoice.id),
            runSpent,
            availableBalance,
            signal,
          });
          if (res.record) runSubmissions.push(res.record);
          if (!res.ok) {
            if (res.stopReason) {
              stopReason = res.stopReason;
              break;
            }
            failedBatches += 1;
            continue;
          }

          includeInstanceInExtend = false;
          extendedCount += stillNeeded.length;

          // Refresh liveUntilLedgerSeq for the extended invoices.
          const afterLedger = res.ledger ?? checkLedger;
          const refreshed = await this.fetchEntriesMap(stillNeeded.map((b) => b.ledgerKeyXdr)).catch(
            () => ({ latestLedger: afterLedger, entriesByKey: new Map<string, LedgerEntryInfo>() }),
          );
          const refLatest = refreshed.latestLedger || afterLedger;
          for (const item of stillNeeded) {
            const observed = refreshed.entriesByKey.get(item.ledgerKeyXdr)?.liveUntilLedgerSeq;
            const liveUntil = observed ?? refLatest + this.extendToLedgers();
            await store.updateAnchorTtl(item.invoice.id, {
              anchorLedgerKey: item.ledgerKeyXdr,
              anchorLiveUntilLedger: liveUntil,
              anchorExpiresAt: estimateExpiryDate(liveUntil, refLatest, this.nowFn()),
            });
          }
        }
      }

      this.lastStopReason = stopReason;
      return {
        skipped: false,
        reason: stopReason,
        latestLedger,
        scanned,
        restored: restoredCount,
        extended: extendedCount,
        skippedThirdParty,
        skippedMissing,
        failedBatches,
        spentStroops: runSpent.value.toString(),
        submissions: runSubmissions,
      };
    } catch (error) {
      this.lastStopReason = 'rpc_error';
      logger.error('TTL keeper pass failed', errorFields(error));
      throw error;
    } finally {
      this.inFlight = false;
      this.clearHealthCache();
    }
  }

  /**
   * Restore (and extend) one invoice's archived anchor on demand for
   * `POST /api/anchors/:id/restore`.
   */
  async restoreInvoiceAnchor(invoice: Invoice): Promise<RestoreAnchorResult> {
    if (!invoice.anchoringTxHash) {
      throw new TtlKeeperError(400, 'INVOICE_NOT_ANCHORED', 'Invoice does not have an on-chain anchor');
    }
    const contractId = this.contractId();
    if (!contractId) {
      throw new TtlKeeperError(
        503,
        'ANCHOR_CONTRACT_NOT_CONFIGURED',
        'Receipt anchoring contract is not configured',
      );
    }
    const secret = this.secretKey();
    if (!secret) {
      throw new TtlKeeperError(
        503,
        'KEEPER_NOT_CONFIGURED',
        'Anchor restore keeper is not configured',
      );
    }

    const signer = StellarSdk.Keypair.fromSecret(secret);
    const store = this.storeProvider();
    const instanceKey = buildContractInstanceLedgerKey(contractId);
    const instanceKeyXdr = instanceKey.toXDR('base64');
    const anchorKey = buildAnchorLedgerKey(contractId, invoice.sellerPublicKey, invoice.id);
    const anchorKeyXdr = anchorKey.toXDR('base64');

    const scan = await this.fetchEntriesMap([instanceKeyXdr, anchorKeyXdr]);
    const latestLedger = scan.latestLedger;
    const instanceEntry = scan.entriesByKey.get(instanceKeyXdr);
    const anchorEntry = scan.entriesByKey.get(anchorKeyXdr);

    const instanceState = classifyLedgerEntry(instanceEntry, latestLedger);
    const anchorState = classifyLedgerEntry(anchorEntry, latestLedger);

    if (instanceState === 'missing') {
      throw new TtlKeeperError(
        404,
        'ANCHOR_CONTRACT_NOT_FOUND',
        'Receipt anchoring contract was not found on chain',
      );
    }
    if (anchorState === 'missing') {
      throw new TtlKeeperError(
        404,
        'ANCHOR_NOT_FOUND',
        'Receipt anchor entry was not found on chain',
      );
    }

    if (instanceState === 'live' && anchorState === 'live') {
      const liveUntil = anchorEntry!.liveUntilLedgerSeq!;
      const approx = estimateExpiryDate(liveUntil, latestLedger, this.nowFn());
      await store.updateAnchorTtl(invoice.id, {
        anchorLedgerKey: anchorKeyXdr,
        anchorLiveUntilLedger: liveUntil,
        anchorExpiresAt: approx,
      });
      this.clearHealthCache();
      return {
        status: 'already_live',
        invoiceId: invoice.id,
        ledgerKey: anchorKeyXdr,
        liveUntilLedger: liveUntil,
        approximateExpiresAt: approx.toISOString(),
      };
    }

    const account = await this.rpc.getAccount(signer.publicKey());
    if (!account) {
      throw new TtlKeeperError(503, 'KEEPER_UNFUNDED', 'Anchor restore keeper is temporarily unavailable');
    }
    const availableBalance = {
      value:
        account.balanceStroops > KEEPER_MIN_BALANCE_STROOPS
          ? account.balanceStroops - KEEPER_MIN_BALANCE_STROOPS
          : 0n,
    };
    this.resetOnDemandWindowIfExpired();

    const keysToRestore: StellarSdk.xdr.LedgerKey[] = [];
    if (instanceState === 'archived') keysToRestore.push(instanceKey);
    if (anchorState === 'archived') keysToRestore.push(anchorKey);

    try {
      const restoreRes = await this.submitWithRetry({
        signer,
        operation: 'restore',
        keys: keysToRestore,
        invoiceIds: [invoice.id],
        runSpent: this.onDemandRunSpent,
        availableBalance,
      });
      if (!restoreRes.ok) {
        const status =
          restoreRes.stopReason === 'daily_budget_reached' || restoreRes.stopReason === 'run_budget_reached'
            ? 429
            : 503;
        throw new TtlKeeperError(
          status,
          restoreRes.stopReason ? restoreRes.stopReason.toUpperCase() : 'RESTORE_FAILED',
          'Could not restore the archived anchor right now',
        );
      }

      const extendRes = await this.submitWithRetry({
        signer,
        operation: 'extend',
        keys: keysToRestore,
        invoiceIds: [invoice.id],
        runSpent: this.onDemandRunSpent,
        availableBalance,
      });

      const refLatest = extendRes.ok
        ? (extendRes.ledger ?? restoreRes.ledger ?? latestLedger)
        : (restoreRes.ledger ?? latestLedger);
      const refreshed = await this.fetchEntriesMap([anchorKeyXdr]).catch(() => ({
        latestLedger: refLatest,
        entriesByKey: new Map<string, LedgerEntryInfo>(),
      }));
      const observed = refreshed.entriesByKey.get(anchorKeyXdr)?.liveUntilLedgerSeq;
      const finalLatest = refreshed.latestLedger || refLatest;
      const liveUntil = observed ?? finalLatest + this.extendToLedgers();
      const approx = estimateExpiryDate(liveUntil, finalLatest, this.nowFn());

      await store.updateAnchorTtl(invoice.id, {
        anchorLedgerKey: anchorKeyXdr,
        anchorLiveUntilLedger: liveUntil,
        anchorExpiresAt: approx,
      });

      return {
        status: 'restored',
        invoiceId: invoice.id,
        ledgerKey: anchorKeyXdr,
        liveUntilLedger: liveUntil,
        approximateExpiresAt: approx.toISOString(),
        restoreTxHash: restoreRes.txHash,
        ...(extendRes.ok ? { extendTxHash: extendRes.txHash } : {}),
      };
    } finally {
      this.clearHealthCache();
    }
  }

  private async fetchHealthData(
    enabled: boolean,
    accountPublicKey: string | null,
  ): Promise<CachedHealthData> {
    let balanceXlm: string | null = null;
    if (enabled && accountPublicKey) {
      try {
        const account = await this.rpc.getAccount(accountPublicKey);
        if (account) {
          balanceXlm = formatStroopsAsXlm(account.balanceStroops);
        }
      } catch (err) {
        logger.warn('Could not load keeper balance for health detail', errorFields(err));
      }
    }

    let nextExpiryLedger: number | null = null;
    let nextExpiryApproximateAt: string | null = null;
    try {
      const anchored = await this.storeProvider().getAnchoredInvoices();
      for (const inv of anchored) {
        if (typeof inv.anchorLiveUntilLedger === 'number' && Number.isFinite(inv.anchorLiveUntilLedger)) {
          if (nextExpiryLedger === null || inv.anchorLiveUntilLedger < nextExpiryLedger) {
            nextExpiryLedger = inv.anchorLiveUntilLedger;
            nextExpiryApproximateAt = inv.anchorExpiresAt
              ? new Date(inv.anchorExpiresAt).toISOString()
              : null;
          }
        }
      }
    } catch (err) {
      logger.warn('Could not compute next anchor expiry for health detail', errorFields(err));
    }

    return {
      cachedAtMs: this.nowFn(),
      enabled,
      accountPublicKey,
      balanceXlm,
      nextExpiryLedger,
      nextExpiryApproximateAt,
    };
  }

  /** Public health detail snapshot (cached to avoid scanning invoices on every request; never exposes any secret). */
  async getHealthSnapshot(): Promise<KeeperHealthSnapshot> {
    this.resetDailyIfRolledOver();
    const enabled = this.isEnabled();
    const accountPublicKey = this.getKeeperPublicKey();
    const now = this.nowFn();
    const cacheKey = `${enabled ? '1' : '0'}:${accountPublicKey ?? ''}`;

    let data: CachedHealthData;
    if (
      this.healthCache &&
      this.healthCache.enabled === enabled &&
      this.healthCache.accountPublicKey === accountPublicKey &&
      now - this.healthCache.cachedAtMs < this.healthCacheTtlMs
    ) {
      data = this.healthCache;
    } else if (this.healthRefreshInFlight && this.healthRefreshInFlight.key === cacheKey) {
      data = await this.healthRefreshInFlight.promise;
    } else {
      const refreshPromise = this.fetchHealthData(enabled, accountPublicKey);
      this.healthRefreshInFlight = { key: cacheKey, promise: refreshPromise };
      try {
        data = await refreshPromise;
        if (this.healthRefreshInFlight?.promise === refreshPromise) {
          this.healthCache = data;
        }
      } finally {
        if (this.healthRefreshInFlight?.promise === refreshPromise) {
          this.healthRefreshInFlight = null;
        }
      }
    }

    return {
      enabled,
      accountPublicKey,
      balanceXlm: data.balanceXlm,
      nextExpiryLedger: data.nextExpiryLedger,
      nextExpiryApproximateAt: data.nextExpiryApproximateAt,
      dailySpentStroops: this.dailySpentStroops.toString(),
      dailyBudgetStroops: this.dailyBudgetStroops().toString(),
      lastRunAt: this.lastRunAt,
      lastStopReason: this.lastStopReason,
    };
  }
}

export const ttlKeeper = new TtlKeeper();
export default ttlKeeper;
