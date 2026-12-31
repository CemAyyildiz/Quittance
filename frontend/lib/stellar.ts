import * as StellarSdk from '@stellar/stellar-sdk';
import { hasAssetTrustline } from './assets';
import { getPublicConfig } from './config';
import { readLocalWallet } from './dev-wallet';
import {
  createHorizonPaymentSource,
  getSharedAccountStreamManager,
  type AccountStreamManager,
} from './account-stream-manager';
import { amountToStroops } from './formatStroops';
import { getActiveWalletAdapter } from './wallet/registry';
import {
  buildClaimTransaction,
  buildClaimableBalanceTransaction,
} from './claimable';
import {
  findPathQuotes,
  isPathQuoteFailure,
  isQuoteStale,
  pathSendMax,
  RequotePathPayment,
  type PathQuote,
} from './pathPayment';
import { extractHorizonCode, mapHorizonError } from './horizonErrorMap';
import {
  computeFeeBumpPerOpFee,
  computeTotalFeeStroops,
  getFeeStats,
  MIN_BASE_FEE_STROOPS,
  type FeeTier,
  type GetFeeStatsOptions,
} from './feeStats';
import {
  clearPendingPayment,
  getActivePaymentInvoiceId,
  loadPendingPayment,
  savePendingPayment,
  type PendingPaymentRecord,
} from './pendingPayment';

export {
  clearPendingPayment,
  loadPendingPayment,
  savePendingPayment,
  type PendingPaymentRecord,
};

// Network configuration
const { network: STELLAR_NETWORK, horizonUrl: HORIZON_URL } = getPublicConfig();

export const NETWORK_PASSPHRASE =
  STELLAR_NETWORK === 'PUBLIC'
    ? StellarSdk.Networks.PUBLIC
    : STELLAR_NETWORK === 'LOCAL'
      ? StellarSdk.Networks.STANDALONE
      : StellarSdk.Networks.TESTNET;

export const server = new StellarSdk.Horizon.Server(HORIZON_URL, {
  allowHttp: STELLAR_NETWORK === 'LOCAL',
});

/** The app-wide payments stream manager (one Horizon stream per account). */
export const getAccountStreams = (): AccountStreamManager =>
  getSharedAccountStreamManager(() => createHorizonPaymentSource(server));

const FRIENDBOT_URL =
  STELLAR_NETWORK === 'LOCAL'
    ? new URL('/friendbot', HORIZON_URL).href
    : 'https://friendbot.stellar.org';

/**
 * The destination cannot hold the asset yet (op_no_trust). The pay flow offers
 * a claimable balance instead of a direct payment.
 */
export class DestinationCannotReceiveError extends Error {
  // A stable name, so a dependency-injected or mocked module still matches.
  readonly name = 'DestinationCannotReceiveError';
}

/** XLM a single-operation payment needs to cover the base network fee. */
export const MIN_XLM_FOR_FEE = Number(StellarSdk.BASE_FEE) / 10_000_000;

/** Default Stellar base reserve per ledger entry (0.5 XLM = 5,000,000 stroops). */
export const DEFAULT_BASE_RESERVE_STROOPS = 5_000_000;

export type WalletNetwork = 'TESTNET' | 'PUBLIC' | 'LOCAL' | 'UNKNOWN';

export const getConfiguredNetwork = (): Exclude<WalletNetwork, 'UNKNOWN'> =>
  getPublicConfig().network;

export const isTestnetNetwork = (): boolean => getConfiguredNetwork() === 'TESTNET';

export interface FeeBalanceRequirement {
  /** Total transaction fee in stroops (per-op fee * operation count). */
  totalFeeStroops?: number;
  /** Minimum XLM reserve required (existing account + any newly added subentries/trustlines). */
  requiredReserveXlm?: number;
  /** Payment amount in XLM when the invoice itself is paid in native XLM. */
  paymentAmountXlm?: number;
}

/**
 * Compute the XLM reserve an account must keep, optionally including a new
 * trustline subentry (edge case: balance covers the payment but not a new
 * trustline reserve).
 */
export function computeRequiredReserveXlm(
  account: Pick<StellarSdk.Horizon.AccountResponse, 'subentry_count'> & {
    num_sponsoring?: number;
    num_sponsored?: number;
  },
  options: { addingTrustline?: boolean; baseReserveStroops?: number } = {},
): number {
  const baseReserveStroops = options.baseReserveStroops ?? DEFAULT_BASE_RESERVE_STROOPS;
  const subentries = Number(account.subentry_count ?? 0);
  const sponsoring = Number(account.num_sponsoring ?? 0);
  const sponsored = Number(account.num_sponsored ?? 0);
  const extra = options.addingTrustline ? 1 : 0;
  const entries = Math.max(2, 2 + subentries + sponsoring - sponsored + extra);
  return (entries * baseReserveStroops) / 10_000_000;
}

/**
 * Check whether the payer's XLM balance covers the chosen total network fee
 * plus any required reserve (and native XLM payment amount when applicable).
 *
 * When called without a second argument, falls back to `MIN_XLM_FOR_FEE` for
 * backward compatibility.
 */
export const hasEnoughXlmForFee = (
  balance: string | number | null | undefined,
  requirement?: FeeBalanceRequirement | number,
): boolean => {
  const amount = typeof balance === 'number' ? balance : Number(balance);
  if (!Number.isFinite(amount)) return false;

  if (requirement === undefined) {
    return amount >= MIN_XLM_FOR_FEE;
  }

  if (typeof requirement === 'number') {
    const feeXlm = Math.max(MIN_BASE_FEE_STROOPS, requirement) / 10_000_000;
    return amount >= feeXlm;
  }

  const feeXlm =
    (requirement.totalFeeStroops !== undefined
      ? Math.max(MIN_BASE_FEE_STROOPS, requirement.totalFeeStroops)
      : Number(StellarSdk.BASE_FEE)) / 10_000_000;
  const reserveXlm = Math.max(0, requirement.requiredReserveXlm ?? 0);
  const paymentXlm = Math.max(0, requirement.paymentAmountXlm ?? 0);
  return amount >= feeXlm + reserveXlm + paymentXlm;
};

export const requestFriendbotFunding = async (publicKey: string): Promise<void> => {
  if (!isTestnetNetwork() && getConfiguredNetwork() !== 'LOCAL') {
    throw new Error('Friendbot funding is only available on testnet');
  }
  if (!isValidPublicKey(publicKey)) {
    throw new Error('Invalid Stellar public key');
  }

  const url = new URL(FRIENDBOT_URL);
  url.searchParams.set('addr', publicKey);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Friendbot request failed with status ${response.status}`);
  }
};

export const getWalletNetwork = async (): Promise<WalletNetwork> => {
  if (readLocalWallet()) return 'LOCAL';
  try {
    const passphrase = (await (await getActiveWalletAdapter()).getNetwork())?.trim();
    if (passphrase === StellarSdk.Networks.TESTNET) return 'TESTNET';
    if (passphrase === StellarSdk.Networks.PUBLIC) return 'PUBLIC';
    if (passphrase === StellarSdk.Networks.STANDALONE) return 'LOCAL';

    // Some locked or older wallets do not expose a passphrase. Do not guess:
    // UNKNOWN only blocks actions that explicitly require a confirmed match.
    return 'UNKNOWN';
  } catch {
    return 'UNKNOWN';
  }
};

export const getNetworkMismatch = (
  walletNetwork: WalletNetwork,
  configuredNetwork: Exclude<WalletNetwork, 'UNKNOWN'> = getConfiguredNetwork(),
): boolean => walletNetwork !== 'UNKNOWN' && walletNetwork !== configuredNetwork;

/**
 * Check whether the selected wallet has an active account.
 */
export const checkWalletConnection = async (): Promise<boolean> => {
  if (readLocalWallet()) return true;
  try {
    return Boolean(await (await getActiveWalletAdapter()).getAddress());
  } catch (error) {
    console.error('Error checking wallet connection:', error);
    return false;
  }
};

/**
 * Whether this site is already allowed to read the wallet. Unlike
 * `requestWalletAccess` this never prompts, so the wallet watcher can poll
 * it. A locked wallet may report allowed while `getUserPublicKey` still
 * fails; callers must treat that as indeterminate, not as a disconnect.
 */
export const isWalletAllowed = async (): Promise<boolean> => {
  if (readLocalWallet()) return true;
  try {
    const adapter = await getActiveWalletAdapter();
    if (adapter.isAuthorized) return await adapter.isAuthorized();
    return Boolean(await adapter.getAddress());
  } catch (error) {
    console.error('Error checking wallet allowance:', error);
    return false;
  }
};

/**
 * Request permission to access wallet
 */
export const requestWalletAccess = async (): Promise<boolean> => {
  if (readLocalWallet()) return true;
  try {
    return Boolean(await (await getActiveWalletAdapter()).connect());
  } catch (error) {
    console.error('Error requesting wallet access:', error);
    return false;
  }
};

/**
 * Get user's public key from wallet
 */
export const getUserPublicKey = async (): Promise<string | null> => {
  const local = readLocalWallet();
  if (local) return local.publicKey();
  try {
    return await (await getActiveWalletAdapter()).getAddress();
  } catch (error) {
    console.error('Error getting public key:', error);
    return null;
  }
};

/**
 * Load account from Stellar network
 */
export const loadAccount = async (
  publicKey: string,
): Promise<StellarSdk.Horizon.AccountResponse> => {
  return await server.loadAccount(publicKey);
};

/**
 * Get account balance
 */
export const getAccountBalance = async (
  publicKey: string,
): Promise<Array<{ assetCode: string; balance: string }>> => {
  try {
    const account = await loadAccount(publicKey);
    return account.balances.map((balance: any) => ({
      assetCode: balance.asset_type === 'native' ? 'XLM' : balance.asset_code,
      balance: balance.balance,
    }));
  } catch (error: any) {
    console.error('Error getting balance:', error);
    // If account not found, return empty balance
    if (error.message?.includes('Not Found') || error.response?.status === 404) {
      return [{ assetCode: 'XLM', balance: '0.0000000' }];
    }
    throw error;
  }
};

export type AssetReadiness = 'ok' | 'no-trustline' | 'insufficient-balance';

const getAssetReadiness = (
  balances: any[],
  assetCode: string,
  assetIssuer: string,
  amount?: string,
): AssetReadiness => {
  const line = balances.find(
    (balance: any) => balance.asset_code === assetCode && balance.asset_issuer === assetIssuer,
  );
  if (!line) {
    return 'no-trustline';
  }
  if (amount && parseFloat(line.balance) < parseFloat(amount)) {
    return 'insufficient-balance';
  }
  return 'ok';
};

/**
 * Check whether an account holds a trustline (and optionally enough balance)
 * for a non-native asset. Used to guide payers before a payment fails.
 */
export const checkAssetReadiness = async (
  publicKey: string,
  assetCode: string,
  assetIssuer: string,
  amount?: string,
): Promise<AssetReadiness> => {
  const account = await loadAccount(publicKey);
  return getAssetReadiness(account.balances as any[], assetCode, assetIssuer, amount);
};

export const buildPaymentTransaction = (
  account: StellarSdk.Horizon.AccountResponse,
  destination: string,
  amount: string,
  memo: string,
  assetCode: string = 'XLM',
  assetIssuer?: string,
  maxTime?: number,
  feePerOpStroops: number | string = StellarSdk.BASE_FEE,
): StellarSdk.Transaction => {
  if (assetCode !== 'XLM' && !assetIssuer) {
    throw new Error(`An issuer is required for ${assetCode} payments.`);
  }

  const asset =
    assetCode === 'XLM'
      ? StellarSdk.Asset.native()
      : new StellarSdk.Asset(assetCode, assetIssuer);

  const normalizedFee = String(
    Math.max(MIN_BASE_FEE_STROOPS, Math.ceil(Number(feePerOpStroops) || MIN_BASE_FEE_STROOPS)),
  );

  const builder = new StellarSdk.TransactionBuilder(account, {
    fee: normalizedFee,
    networkPassphrase: NETWORK_PASSPHRASE,
  });

  if (
    assetCode !== 'XLM' &&
    assetIssuer &&
    !hasAssetTrustline(account.balances as any[], assetCode, assetIssuer)
  ) {
    builder.addOperation(
      StellarSdk.Operation.changeTrust({
        asset,
      }),
    );
  }

  builder
    .addOperation(
      StellarSdk.Operation.payment({
        destination,
        asset,
        amount,
      }),
    )
    .addMemo(StellarSdk.Memo.text(memo));

  // A payment for an invoice must not outlive the invoice: bound it to the
  // invoice expiry (unix seconds). Otherwise fall back to a short window.
  if (maxTime !== undefined) {
    builder.setTimebounds(0, maxTime);
  } else {
    builder.setTimeout(180);
  }

  return builder.build();
};

export const getPaymentPathQuotes = (
  payer: string,
  code: string,
  issuer: string | undefined,
  amount: string,
  signal?: AbortSignal,
) =>
  findPathQuotes(
    HORIZON_URL,
    payer,
    code === 'XLM' ? StellarSdk.Asset.native() : new StellarSdk.Asset(code, issuer),
    amount,
    BigInt(StellarSdk.BASE_FEE),
    signal,
  );

export function buildPathPaymentTransaction(
  account: StellarSdk.Horizon.AccountResponse,
  destination: string,
  amount: string,
  memo: string,
  quote: PathQuote,
  slippageBps: number,
  maxTime?: number,
  feePerOpStroops: number | string = StellarSdk.BASE_FEE,
) {
  const sendMax = pathSendMax(quote.sourceAmount, slippageBps);
  if (BigInt(amountToStroops(sendMax)!) > quote.available) {
    throw new RequotePathPayment(
      'The selected balance cannot cover the spending limit. Lower slippage or choose another asset.',
    );
  }
  const quoteExpiry = Math.floor(quote.quotedAt / 1000) + 60;
  const normalizedFee = String(
    Math.max(MIN_BASE_FEE_STROOPS, Math.ceil(Number(feePerOpStroops) || MIN_BASE_FEE_STROOPS)),
  );
  return new StellarSdk.TransactionBuilder(account, {
    fee: normalizedFee,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      StellarSdk.Operation.pathPaymentStrictReceive({
        sendAsset: quote.source,
        sendMax,
        destination,
        destAsset: quote.destination,
        destAmount: amount,
        path: quote.path,
      }),
    )
    .addMemo(StellarSdk.Memo.text(memo))
    .setTimebounds(0, Math.min(maxTime ?? quoteExpiry, quoteExpiry))
    .build();
}

/** Validity of a payment offered for fee sponsorship; the server accepts at most 300 s. */
export const FEE_SPONSOR_WINDOW_SECONDS = 120;

/**
 * Wrap an already-built inner payment transaction in a fee-bump transaction.
 * Computes a CAP-15-valid bump per-operation fee from the inner transaction's
 * fee and operation count so the bump can raise the bid of a stuck payment.
 */
export const buildFeeBumpPaymentTransaction = (
  innerTransaction: StellarSdk.Transaction,
  feeSource: string,
  feePerOpStroops?: number,
  options?: { minIncrementStroops?: number; maxFeeStroops?: number },
): StellarSdk.FeeBumpTransaction => {
  const bumpPerOp = computeFeeBumpPerOpFee(
    Number(innerTransaction.fee),
    innerTransaction.operations.length,
    feePerOpStroops,
    options,
  );
  return StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
    feeSource,
    String(bumpPerOp),
    innerTransaction,
    NETWORK_PASSPHRASE,
  );
};

// ---------------------------------------------------------------------------
// Staged payment pipeline (#1239) & dynamic fee recovery (#1240)
// ---------------------------------------------------------------------------

export type PaymentErrorKind =
  | 'WalletRejected'
  | 'AccountNotFunded'
  | 'Underfunded'
  | 'NoTrust'
  | 'BadSequence'
  | 'Expired'
  | 'SubmitTimeout'
  | 'NetworkError'
  | 'InsufficientFee';

export interface PaymentStageError {
  kind: PaymentErrorKind;
  message: string;
  horizonCode?: string;
  cause?: unknown;
}

export type PaymentStageResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: PaymentStageError };

/** Error thrown by `sendPayment` carrying the typed stage error kind and Horizon code. */
export class PaymentPipelineError extends Error {
  readonly kind: PaymentErrorKind;
  readonly horizonCode?: string;

  constructor(stageError: PaymentStageError) {
    super(stageError.message);
    this.name = 'PaymentPipelineError';
    this.kind = stageError.kind;
    this.horizonCode = stageError.horizonCode;
    if (stageError.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = stageError.cause;
    }
  }
}

export interface HorizonLikeServer {
  loadAccount(_publicKey: string): Promise<StellarSdk.Horizon.AccountResponse>;
  submitTransaction(
    _transaction: StellarSdk.Transaction | StellarSdk.FeeBumpTransaction,
  ): Promise<{ hash: string; ledger?: number; successful?: boolean }>;
  transactions(): {
    transaction(_hash: string): {
      call(): Promise<{ hash?: string; successful?: boolean; [key: string]: unknown }>;
    };
  };
  feeStats?: () => Promise<any>;
}

export interface BuildPaymentParams {
  destination: string;
  amount: string;
  memo: string;
  assetCode?: string;
  assetIssuer?: string;
  maxTime?: number;
  pathPayment?: { quote: PathQuote; slippageBps: number };
  /** Chosen fee tier from live fee stats (defaults to 'typical'). */
  feeTier?: FeeTier;
  /** Explicit per-operation fee override in stroops. */
  feePerOpStroops?: number;
  feeStatsOptions?: GetFeeStatsOptions;
  /** Optional pre-resolved payer public key (skips the wallet lookup when provided). */
  payerPublicKey?: string;
  /** Injectable Horizon server for testing. */
  horizonServer?: HorizonLikeServer;
}

export interface BuiltPayment {
  transaction: StellarSdk.Transaction;
  xdr: string;
  payerPublicKey: string;
  maxTime: number;
  operationCount: number;
  feePerOpStroops: number;
  totalFeeStroops: number;
  isFallbackFee: boolean;
}

export interface SignPaymentOptions {
  invoiceId?: string;
  feeSource?: string;
  feeBumpPerOpStroops?: number;
  sponsorFee?: (_innerTransactionXdr: string, _payer: string) => Promise<string | undefined>;
  signTransactionFn?: typeof signWalletTransaction;
}

export interface SignedPayment {
  transaction: StellarSdk.Transaction | StellarSdk.FeeBumpTransaction;
  signedXdr: string;
  innerSignedXdr: string;
  /** Outer transaction hash (for fee bumps, the outer fee-bump hash). */
  txHash: string;
  maxTime: number;
  isFeeBump: boolean;
  feePerOpStroops: number;
  operationCount: number;
  payerPublicKey: string;
  invoiceId?: string;
}

export interface SubmitPaymentOptions {
  horizonServer?: HorizonLikeServer;
}

export interface SubmittedPayment {
  txHash: string;
  ledger?: number;
  result: unknown;
}

export interface ConfirmPaymentTarget {
  txHash: string;
  signedXdr?: string;
  maxTime: number;
  invoiceId?: string;
}

export interface ConfirmPaymentOptions {
  horizonServer?: HorizonLikeServer;
  /** Resubmit the signed envelope when Horizon returns 404 (safe by sequence number). */
  resubmitOnMissing?: boolean;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  now?: () => number;
  sleep?: (_ms: number, _signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /** Invoked on each pending poll with elapsed ms so the UI can offer a speed-up fee bump. */
  onStillPending?: (_elapsedMs: number) => void;
}

export interface ConfirmedPayment {
  txHash: string;
  transaction: unknown;
}

export interface SendPaymentOptions {
  invoiceId?: string;
  pathPayment?: { quote: PathQuote; slippageBps: number };
  /** Account that pays the network fee by wrapping the payment in a fee bump. */
  feeSource?: string;
  /**
   * Asks the server to wrap the signed payment in a sponsor-paid fee bump.
   * Resolving to undefined submits the payment with payer-paid fees.
   */
  sponsorFee?: (_innerTransactionXdr: string, _payer: string) => Promise<string | undefined>;
  /** Invoice expiry in unix seconds; bounds the payment transaction. */
  maxTime?: number;
  /** Fee bid tier (`low`, `typical`, `high`). Defaults to `typical`. */
  feeTier?: FeeTier;
  /** Explicit per-operation fee in stroops (overrides `feeTier`). */
  feePerOpStroops?: number;
  feeStatsOptions?: GetFeeStatsOptions;
  horizonServer?: HorizonLikeServer;
  /** Called before the automatic rebuild & second wallet prompt on `tx_bad_seq`. */
  onBadSequenceRebuild?: (_message: string) => void;
  /** Called during confirmation polling while a submitted transaction is still pending. */
  onStillPending?: (_elapsedMs: number, _pending: PendingPaymentRecord) => void;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  now?: () => number;
  sleep?: (_ms: number, _signal?: AbortSignal) => Promise<void>;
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
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function extractHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const err = error as { status?: unknown; response?: { status?: unknown } };
  if (typeof err.response?.status === 'number') return err.response.status;
  if (typeof err.status === 'number') return err.status;
  return undefined;
}

function isNotFoundHttpError(error: unknown): boolean {
  const status = extractHttpStatus(error);
  if (status === 404) return true;
  const msg = (error as { message?: unknown })?.message;
  return typeof msg === 'string' && /\bnot found\b/i.test(msg);
}

/**
 * Map any Horizon / network submission error through `horizonErrorMap.ts` into
 * a typed `PaymentStageError`.
 */
export function classifyHorizonPaymentError(error: unknown): PaymentStageError {
  const rawCode = extractHorizonCode(error);
  const status = extractHttpStatus(error);
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';

  if (rawCode) {
    const mapped = mapHorizonError(rawCode);
    const code = mapped.code;
    if (code === 'tx_bad_seq') {
      return { kind: 'BadSequence', message: mapped.message, horizonCode: code, cause: error };
    }
    if (code === 'tx_too_late') {
      return { kind: 'Expired', message: mapped.message, horizonCode: code, cause: error };
    }
    if (code === 'tx_insufficient_fee') {
      return { kind: 'InsufficientFee', message: mapped.message, horizonCode: code, cause: error };
    }
    if (code === 'op_underfunded' || code === 'tx_insufficient_balance' || code === 'op_low_reserve') {
      return { kind: 'Underfunded', message: mapped.message, horizonCode: code, cause: error };
    }
    if (code === 'op_no_trust' || code === 'op_src_no_trust') {
      return { kind: 'NoTrust', message: mapped.message, horizonCode: code, cause: error };
    }
    if (code === 'tx_no_source_account') {
      return { kind: 'AccountNotFunded', message: mapped.message, horizonCode: code, cause: error };
    }
    if (code === 'timeout') {
      return { kind: 'SubmitTimeout', message: mapped.message, horizonCode: code, cause: error };
    }
    return { kind: 'NetworkError', message: mapped.message, horizonCode: code, cause: error };
  }

  if (
    status === 504 ||
    status === 408 ||
    (error as { code?: unknown })?.code === 'ECONNABORTED' ||
    (error as { code?: unknown })?.code === 'ETIMEDOUT' ||
    /timeout|timed out|gateway time-?out/i.test(rawMessage)
  ) {
    const mapped = mapHorizonError('timeout');
    return {
      kind: 'SubmitTimeout',
      message: mapped.message,
      horizonCode: 'timeout',
      cause: error,
    };
  }

  if (status === 429) {
    const mapped = mapHorizonError('rate_limit_exceeded');
    return {
      kind: 'NetworkError',
      message: mapped.message,
      horizonCode: 'rate_limit_exceeded',
      cause: error,
    };
  }

  if (status === 404) {
    const mapped = mapHorizonError('not_found');
    return { kind: 'AccountNotFunded', message: mapped.message, horizonCode: 'not_found', cause: error };
  }

  if (status !== undefined && status >= 500) {
    const mapped = mapHorizonError('server_error');
    return { kind: 'NetworkError', message: mapped.message, horizonCode: 'server_error', cause: error };
  }

  const mapped = mapHorizonError(rawMessage || 'server_error');
  return {
    kind: 'NetworkError',
    message: mapped.known ? mapped.message : rawMessage || mapped.message,
    cause: error,
  };
}

/**
 * Stage 1: Load the payer's account, price the per-operation fee from live fee
 * statistics, and build the unsigned Stellar payment transaction.
 */
export async function buildPayment(
  params: BuildPaymentParams,
): Promise<PaymentStageResult<BuiltPayment>> {
  const {
    destination,
    amount,
    memo,
    assetCode = 'XLM',
    assetIssuer,
    maxTime,
    pathPayment,
    feeTier = 'typical',
    feePerOpStroops: explicitFeePerOp,
    feeStatsOptions,
    horizonServer = server as unknown as HorizonLikeServer,
  } = params;

  try {
    let payerPublicKey = params.payerPublicKey;
    if (!payerPublicKey) {
      const connected = await checkWalletConnection();
      if (!connected) {
        return {
          ok: false,
          error: { kind: 'WalletRejected', message: 'Wallet not connected' },
        };
      }
      payerPublicKey = (await getUserPublicKey()) ?? undefined;
      if (!payerPublicKey) {
        return {
          ok: false,
          error: { kind: 'WalletRejected', message: 'Could not get user public key' },
        };
      }
    }

    let account: StellarSdk.Horizon.AccountResponse;
    try {
      account = await horizonServer.loadAccount(payerPublicKey);
    } catch (error) {
      if (isNotFoundHttpError(error)) {
        return {
          ok: false,
          error: {
            kind: 'AccountNotFunded',
            message: 'Account not funded. Please get test XLM from Stellar Laboratory first.',
            horizonCode: 'tx_no_source_account',
            cause: error,
          },
        };
      }
      return { ok: false, error: classifyHorizonPaymentError(error) };
    }

    if (!pathPayment && assetCode !== 'XLM' && assetIssuer) {
      const readiness = getAssetReadiness(
        account.balances as any[],
        assetCode,
        assetIssuer,
        amount,
      );
      if (readiness === 'insufficient-balance') {
        const mapped = mapHorizonError('op_underfunded');
        return {
          ok: false,
          error: {
            kind: 'Underfunded',
            message: mapped.message,
            horizonCode: 'op_underfunded',
          },
        };
      }
    }

    let feePerOpStroops: number;
    let isFallbackFee = false;
    if (explicitFeePerOp !== undefined) {
      feePerOpStroops = Math.max(MIN_BASE_FEE_STROOPS, Math.ceil(explicitFeePerOp));
    } else {
      const stats = await getFeeStats({
        horizonUrl: HORIZON_URL,
        ...(horizonServer.feeStats ? { fetcher: () => horizonServer.feeStats!() } : {}),
        ...feeStatsOptions,
      });
      feePerOpStroops = stats.bids[feeTier];
      isFallbackFee = stats.isFallback;
    }

    let transaction: StellarSdk.Transaction;
    if (pathPayment) {
      const { quote, slippageBps } = pathPayment;
      const invoiceAsset =
        assetCode === 'XLM'
          ? StellarSdk.Asset.native()
          : new StellarSdk.Asset(assetCode, assetIssuer);
      if (
        quote.payer !== payerPublicKey ||
        !quote.destination.equals(invoiceAsset) ||
        amountToStroops(quote.destinationAmount) !== amountToStroops(amount) ||
        isQuoteStale(quote)
      ) {
        throw new RequotePathPayment('The quote changed or expired. Refresh the quote before signing.');
      }
      transaction = buildPathPaymentTransaction(
        account,
        destination,
        amount,
        memo,
        quote,
        slippageBps,
        maxTime,
        feePerOpStroops,
      );
    } else {
      transaction = buildPaymentTransaction(
        account,
        destination,
        amount,
        memo,
        assetCode,
        assetIssuer,
        maxTime,
        feePerOpStroops,
      );
    }

    const operationCount = transaction.operations.length;
    const totalFeeStroops = computeTotalFeeStroops(feePerOpStroops, operationCount);
    const resolvedMaxTime =
      Number(transaction.timeBounds?.maxTime) ||
      maxTime ||
      Math.floor(Date.now() / 1000) + 180;

    return {
      ok: true,
      value: {
        transaction,
        xdr: transaction.toXDR(),
        payerPublicKey,
        maxTime: resolvedMaxTime,
        operationCount,
        feePerOpStroops,
        totalFeeStroops,
        isFallbackFee,
      },
    };
  } catch (error) {
    if (error instanceof RequotePathPayment) throw error;
    return { ok: false, error: classifyHorizonPaymentError(error) };
  }
}

/**
 * Stage 2: Ask the wallet to sign the payment (and optionally wrap it in a
 * sponsored or manual fee bump), compute the outer transaction hash BEFORE
 * submission, and persist it in `sessionStorage` under the invoice id.
 *
 * Nothing is persisted if the user rejects or closes the tab during signing.
 */
export async function signPayment(
  built: BuiltPayment,
  options: SignPaymentOptions = {},
): Promise<PaymentStageResult<SignedPayment>> {
  const signFn = options.signTransactionFn ?? signWalletTransaction;
  const feeSource = options.feeSource?.trim();
  const sponsored = Boolean(options.sponsorFee) && !feeSource;
  const invoiceId = options.invoiceId ?? getActivePaymentInvoiceId();

  let signedInnerXdr: string;
  try {
    signedInnerXdr = await signFn(built.xdr, {
      networkPassphrase: NETWORK_PASSPHRASE,
      ...(feeSource || sponsored ? { accountToSign: built.payerPublicKey } : {}),
    });
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error ?? '');
    return {
      ok: false,
      error: {
        kind: 'WalletRejected',
        message: rawMsg || 'Transaction signing was declined in wallet.',
        cause: error,
      },
    };
  }

  let submitTx: StellarSdk.Transaction | StellarSdk.FeeBumpTransaction;
  try {
    submitTx = StellarSdk.TransactionBuilder.fromXDR(signedInnerXdr, NETWORK_PASSPHRASE);
  } catch (error) {
    return {
      ok: false,
      error: {
        kind: 'WalletRejected',
        message: 'Wallet returned an invalid transaction envelope.',
        cause: error,
      },
    };
  }

  let isFeeBump = submitTx instanceof StellarSdk.FeeBumpTransaction;
  let effectiveFeePerOp = built.feePerOpStroops;

  if (sponsored && options.sponsorFee && submitTx instanceof StellarSdk.Transaction) {
    const inner = submitTx;
    const sponsoredXdr = await options
      .sponsorFee(inner.toXDR(), built.payerPublicKey)
      .catch(() => undefined);
    if (sponsoredXdr) {
      const bump = StellarSdk.TransactionBuilder.fromXDR(sponsoredXdr, NETWORK_PASSPHRASE);
      // Only submit the sponsor's envelope when it wraps the payment the payer signed.
      if (
        bump instanceof StellarSdk.FeeBumpTransaction &&
        bump.innerTransaction.hash().equals(inner.hash())
      ) {
        submitTx = bump;
        isFeeBump = true;
      }
    }
  }

  if (feeSource) {
    if (!(submitTx instanceof StellarSdk.Transaction)) {
      return {
        ok: false,
        error: {
          kind: 'WalletRejected',
          message: 'A fee bump can only wrap a regular payment transaction.',
        },
      };
    }

    const bumpTarget = options.feeBumpPerOpStroops ?? built.feePerOpStroops;
    const feeBumpTx = buildFeeBumpPaymentTransaction(submitTx, feeSource, bumpTarget);
    let signedFeeBumpXdr: string;
    try {
      signedFeeBumpXdr = await signFn(feeBumpTx.toXDR(), {
        networkPassphrase: NETWORK_PASSPHRASE,
        accountToSign: feeSource,
      });
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error ?? '');
      return {
        ok: false,
        error: {
          kind: 'WalletRejected',
          message: rawMsg || 'Fee-bump signing was declined in wallet.',
          cause: error,
        },
      };
    }

    submitTx = StellarSdk.TransactionBuilder.fromXDR(signedFeeBumpXdr, NETWORK_PASSPHRASE);
    isFeeBump = submitTx instanceof StellarSdk.FeeBumpTransaction;
    effectiveFeePerOp = computeFeeBumpPerOpFee(
      Number(built.transaction.fee),
      built.operationCount,
      bumpTarget,
    );
  }

  // Compute the outer transaction hash BEFORE submission so a timeout or page
  // reload never loses track of the in-flight payment.
  const txHash = submitTx.hash().toString('hex');
  const signedXdr = submitTx.toXDR();

  if (invoiceId) {
    savePendingPayment({
      invoiceId,
      txHash,
      signedXdr,
      innerSignedXdr: signedInnerXdr,
      maxTime: built.maxTime,
      feePerOpStroops: effectiveFeePerOp,
      operationCount: built.operationCount,
      isFeeBump,
      createdAt: Date.now(),
    });
  }

  return {
    ok: true,
    value: {
      transaction: submitTx,
      signedXdr,
      innerSignedXdr: signedInnerXdr,
      txHash,
      maxTime: built.maxTime,
      isFeeBump,
      feePerOpStroops: effectiveFeePerOp,
      operationCount: built.operationCount,
      payerPublicKey: built.payerPublicKey,
      invoiceId,
    },
  };
}

/**
 * Stage 3: Submit a signed transaction envelope to Horizon and map any
 * rejection through `horizonErrorMap.ts`.
 */
export async function submitPayment(
  signed: Pick<SignedPayment, 'transaction' | 'txHash'>,
  options: SubmitPaymentOptions = {},
): Promise<PaymentStageResult<SubmittedPayment>> {
  const horizonServer = options.horizonServer ?? (server as unknown as HorizonLikeServer);
  try {
    const result = await horizonServer.submitTransaction(signed.transaction);
    return {
      ok: true,
      value: {
        txHash: result.hash || signed.txHash,
        ledger: result.ledger,
        result,
      },
    };
  } catch (error) {
    return { ok: false, error: classifyHorizonPaymentError(error) };
  }
}

/**
 * Stage 4: Poll Horizon by transaction hash (and optionally resubmit the exact
 * same signed envelope, which is safe by sequence number) until the transaction
 * is confirmed, definitively fails, or its `maxTime` time bound passes.
 *
 * Handles the edge case where a resubmission returns `tx_bad_seq` because the
 * earlier submission already succeeded on chain.
 */
export async function confirmPayment(
  pending: ConfirmPaymentTarget,
  options: ConfirmPaymentOptions = {},
): Promise<PaymentStageResult<ConfirmedPayment>> {
  const horizonServer = options.horizonServer ?? (server as unknown as HorizonLikeServer);
  const resubmitOnMissing = options.resubmitOnMissing ?? Boolean(pending.signedXdr);
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const maxPollAttempts = options.maxPollAttempts ?? 60;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const signal = options.signal;
  const startedAt = now();

  const checkByHash = async (): Promise<
    | { state: 'confirmed'; txHash: string; transaction: unknown }
    | { state: 'failed'; error: PaymentStageError }
    | { state: 'missing' }
    | { state: 'error'; error: PaymentStageError }
  > => {
    try {
      const tx = await horizonServer.transactions().transaction(pending.txHash).call();
      if (tx.successful === true) {
        return { state: 'confirmed', txHash: String(tx.hash || pending.txHash), transaction: tx };
      }
      if (tx.successful === false) {
        const mapped = mapHorizonError('tx_failed');
        return {
          state: 'failed',
          error: { kind: 'NetworkError', message: mapped.message, horizonCode: 'tx_failed' },
        };
      }
      return { state: 'confirmed', txHash: String(tx.hash || pending.txHash), transaction: tx };
    } catch (error) {
      if (isNotFoundHttpError(error)) {
        return { state: 'missing' };
      }
      return { state: 'error', error: classifyHorizonPaymentError(error) };
    }
  };

  for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
    if (signal?.aborted) {
      return {
        ok: false,
        error: { kind: 'NetworkError', message: 'Payment confirmation was cancelled.' },
      };
    }

    const lookup = await checkByHash();
    if (lookup.state === 'confirmed') {
      return { ok: true, value: { txHash: lookup.txHash, transaction: lookup.transaction } };
    }
    if (lookup.state === 'failed') {
      return { ok: false, error: lookup.error };
    }

    const nowSeconds = Math.floor(now() / 1000);
    if (lookup.state === 'missing' && nowSeconds > pending.maxTime) {
      // Do one final lookup in case the transaction closed right at maxTime.
      const finalCheck = await checkByHash();
      if (finalCheck.state === 'confirmed') {
        return {
          ok: true,
          value: { txHash: finalCheck.txHash, transaction: finalCheck.transaction },
        };
      }
      const mapped = mapHorizonError('tx_too_late');
      return {
        ok: false,
        error: { kind: 'Expired', message: mapped.message, horizonCode: 'tx_too_late' },
      };
    }

    if (lookup.state === 'missing' && resubmitOnMissing && pending.signedXdr) {
      try {
        const envelope = StellarSdk.TransactionBuilder.fromXDR(
          pending.signedXdr,
          NETWORK_PASSPHRASE,
        );
        const submitRes = await submitPayment(
          { transaction: envelope, txHash: pending.txHash },
          { horizonServer },
        );
        if (submitRes.ok) {
          return {
            ok: true,
            value: { txHash: submitRes.value.txHash, transaction: submitRes.value.result },
          };
        }

        if (submitRes.error.kind === 'BadSequence') {
          // Edge case: the original submission already succeeded and consumed
          // the sequence number, so a resubmission gets tx_bad_seq.
          const afterSeqCheck = await checkByHash();
          if (afterSeqCheck.state === 'confirmed') {
            return {
              ok: true,
              value: {
                txHash: afterSeqCheck.txHash,
                transaction: afterSeqCheck.transaction,
              },
            };
          }
          return { ok: false, error: submitRes.error };
        }

        // Definitive rejections stop immediately; timeouts/network errors keep polling.
        if (
          submitRes.error.kind !== 'SubmitTimeout' &&
          submitRes.error.kind !== 'NetworkError'
        ) {
          return { ok: false, error: submitRes.error };
        }
      } catch {
        // Malformed XDR falls back to passive hash polling until maxTime.
      }
    }

    options.onStillPending?.(now() - startedAt);

    if (attempt + 1 < maxPollAttempts) {
      try {
        await sleep(pollIntervalMs, signal);
      } catch {
        return {
          ok: false,
          error: { kind: 'NetworkError', message: 'Payment confirmation was cancelled.' },
        };
      }
    }
  }

  return {
    ok: false,
    error: {
      kind: 'SubmitTimeout',
      message: mapHorizonError('timeout').message,
      horizonCode: 'timeout',
    },
  };
}

/**
 * Speed up a pending payment by wrapping its already-signed inner transaction
 * in a fee bump at a higher per-operation bid (works even when the fee source
 * is the same account as the inner transaction).
 */
export async function speedUpPendingPayment(
  pending: PendingPaymentRecord,
  options: {
    feeSource?: string;
    targetFeePerOpStroops: number;
    horizonServer?: HorizonLikeServer;
    signTransactionFn?: typeof signWalletTransaction;
  },
): Promise<PaymentStageResult<{ txHash: string; updatedRecord: PendingPaymentRecord }>> {
  const rawInnerXdr = pending.innerSignedXdr ?? (!pending.isFeeBump ? pending.signedXdr : undefined);
  if (!rawInnerXdr) {
    return {
      ok: false,
      error: {
        kind: 'WalletRejected',
        message: 'Inner payment transaction is unavailable for speed-up.',
      },
    };
  }

  let innerTx: StellarSdk.Transaction;
  try {
    const decoded = StellarSdk.TransactionBuilder.fromXDR(rawInnerXdr, NETWORK_PASSPHRASE);
    if (decoded instanceof StellarSdk.FeeBumpTransaction) {
      innerTx = decoded.innerTransaction;
    } else {
      innerTx = decoded;
    }
  } catch (error) {
    return {
      ok: false,
      error: {
        kind: 'WalletRejected',
        message: 'Could not decode inner transaction for fee bump.',
        cause: error,
      },
    };
  }

  const feeSource = options.feeSource?.trim() || innerTx.source;
  const bumpPerOp = computeFeeBumpPerOpFee(
    Number(innerTx.fee),
    innerTx.operations.length,
    options.targetFeePerOpStroops,
    { minIncrementStroops: 100 },
  );
  const feeBump = buildFeeBumpPaymentTransaction(innerTx, feeSource, bumpPerOp);
  const signFn = options.signTransactionFn ?? signWalletTransaction;

  let signedBumpXdr: string;
  try {
    signedBumpXdr = await signFn(feeBump.toXDR(), {
      networkPassphrase: NETWORK_PASSPHRASE,
      accountToSign: feeSource,
    });
  } catch (error) {
    return {
      ok: false,
      error: {
        kind: 'WalletRejected',
        message: error instanceof Error ? error.message : 'Fee-bump signing was declined.',
        cause: error,
      },
    };
  }

  const signedBump = StellarSdk.TransactionBuilder.fromXDR(signedBumpXdr, NETWORK_PASSPHRASE);
  const outerHash = signedBump.hash().toString('hex');
  const updatedRecord: PendingPaymentRecord = {
    ...pending,
    txHash: outerHash,
    signedXdr: signedBumpXdr,
    innerSignedXdr: innerTx.toXDR(),
    feePerOpStroops: bumpPerOp,
    isFeeBump: true,
    createdAt: Date.now(),
  };
  if (pending.invoiceId) {
    savePendingPayment(updatedRecord);
  }

  const submitted = await submitPayment(
    { transaction: signedBump, txHash: outerHash },
    { horizonServer: options.horizonServer },
  );
  if (submitted.ok) {
    return { ok: true, value: { txHash: submitted.value.txHash, updatedRecord } };
  }
  if (submitted.error.kind === 'SubmitTimeout' || submitted.error.kind === 'NetworkError') {
    const confirmed = await confirmPayment(updatedRecord, {
      horizonServer: options.horizonServer,
      resubmitOnMissing: true,
    });
    if (confirmed.ok) {
      return { ok: true, value: { txHash: confirmed.value.txHash, updatedRecord } };
    }
    return confirmed;
  }
  return submitted;
}

/**
 * Send payment with memo as a thin composition of `buildPayment`,
 * `signPayment`, `submitPayment`, and `confirmPayment`.
 *
 * - Persists the pre-computed outer hash + signed XDR in `sessionStorage`
 *   under the invoice id before submission.
 * - On `SubmitTimeout` or `NetworkError`, resubmits the exact same signed
 *   envelope and polls Horizon by hash until found, failed, or expired.
 * - On `tx_bad_seq`, checks whether the hash already landed; if not, rebuilds
 *   once with a freshly loaded account and prompts the wallet again.
 * - Every Horizon result code is mapped through `horizonErrorMap.ts`.
 */
export const sendPayment = async (
  destination: string,
  amount: string,
  memo: string,
  assetCode: string = 'XLM',
  assetIssuer?: string,
  maxTimeOrOptions?: number | SendPaymentOptions,
  extraOptions?: SendPaymentOptions,
): Promise<string> => {
  // Accept both (…, maxTime, options) and (…, options) call shapes.
  const options: SendPaymentOptions =
    typeof maxTimeOrOptions === 'number'
      ? { ...extraOptions, maxTime: maxTimeOrOptions }
      : { ...extraOptions, ...maxTimeOrOptions };

  // A sponsored payment is only signed for a short window (#1241).
  const sponsored = Boolean(options.sponsorFee) && !options.feeSource?.trim();
  const sponsorDeadline = Math.floor(Date.now() / 1000) + FEE_SPONSOR_WINDOW_SECONDS;
  const maxTime = sponsored
    ? Math.min(options.maxTime ?? sponsorDeadline, sponsorDeadline)
    : options.maxTime;
  const invoiceId = options.invoiceId ?? getActivePaymentInvoiceId();
  const horizonServer = options.horizonServer ?? (server as unknown as HorizonLikeServer);

  const runOnce = async (
    allowBadSeqRebuild: boolean,
  ): Promise<string> => {
    const built = await buildPayment({
      destination,
      amount,
      memo,
      assetCode,
      assetIssuer,
      maxTime,
      pathPayment: options.pathPayment,
      feeTier: options.feeTier,
      feePerOpStroops: options.feePerOpStroops,
      feeStatsOptions: options.feeStatsOptions,
      horizonServer,
    });
    if (!built.ok) {
      throw new PaymentPipelineError(built.error);
    }

    const signed = await signPayment(built.value, {
      invoiceId,
      feeSource: options.feeSource,
      feeBumpPerOpStroops: options.feePerOpStroops ?? built.value.feePerOpStroops,
      sponsorFee: options.sponsorFee,
    });
    if (!signed.ok) {
      throw new PaymentPipelineError(signed.error);
    }

    const submitted = await submitPayment(signed.value, { horizonServer });
    if (submitted.ok) {
      return submitted.value.txHash;
    }

    const err = submitted.error;

    if (options.pathPayment && isPathQuoteFailure(err.cause)) {
      if (invoiceId) clearPendingPayment(invoiceId);
      throw new RequotePathPayment(
        'The exchange rate moved. Refresh the quote before trying again.',
      );
    }

    // Timeout or network error: never discard the signed transaction —
    // resubmit the exact same envelope and poll Horizon by hash until confirmed or expired.
    if (err.kind === 'SubmitTimeout' || err.kind === 'NetworkError') {
      const pendingRecord: PendingPaymentRecord = {
        invoiceId: invoiceId ?? '',
        txHash: signed.value.txHash,
        signedXdr: signed.value.signedXdr,
        innerSignedXdr: signed.value.innerSignedXdr,
        maxTime: signed.value.maxTime,
        feePerOpStroops: signed.value.feePerOpStroops,
        operationCount: signed.value.operationCount,
        isFeeBump: signed.value.isFeeBump,
        createdAt: Date.now(),
      };
      const confirmed = await confirmPayment(pendingRecord, {
        horizonServer,
        resubmitOnMissing: true,
        pollIntervalMs: options.pollIntervalMs,
        maxPollAttempts: options.maxPollAttempts,
        now: options.now,
        sleep: options.sleep,
        onStillPending: options.onStillPending
          ? (elapsedMs) => options.onStillPending!(elapsedMs, pendingRecord)
          : undefined,
      });
      if (confirmed.ok) {
        return confirmed.value.txHash;
      }
      if (invoiceId && confirmed.error.kind !== 'SubmitTimeout') {
        clearPendingPayment(invoiceId);
      }
      throw new PaymentPipelineError(confirmed.error);
    }

    if (assetCode !== 'XLM') {
      const opCodes: string[] =
        (err.cause as any)?.response?.data?.extras?.result_codes?.operations || [];
      // Payer-side no_trust is caught above, so this one is the destination's.
      // The pay flow turns this into an offer to use a claimable balance.
      if (err.horizonCode === 'op_no_trust' || opCodes.includes('op_no_trust')) {
        if (invoiceId) clearPendingPayment(invoiceId);
        throw new DestinationCannotReceiveError(
          `The destination account has no ${assetCode} trustline, so it cannot receive ${assetCode} yet.`,
        );
      }
    }

    // tx_bad_seq: first verify the hash didn't already land; otherwise rebuild
    // once with a freshly loaded account and explain the second wallet prompt.
    if (err.kind === 'BadSequence') {
      try {
        const existing = await horizonServer
          .transactions()
          .transaction(signed.value.txHash)
          .call();
        if (existing?.successful === true) {
          return String(existing.hash || signed.value.txHash);
        }
      } catch {
        // Not found on Horizon — genuinely stale sequence number.
      }

      if (invoiceId) clearPendingPayment(invoiceId);
      if (allowBadSeqRebuild) {
        options.onBadSequenceRebuild?.(
          'Your account sequence number changed. Rebuilding the payment — please confirm again in your wallet.',
        );
        return runOnce(false);
      }
      throw new PaymentPipelineError(err);
    }

    // Definitive rejection: clear any persisted pending payment so the payer can fix & retry.
    if (invoiceId) clearPendingPayment(invoiceId);
    throw new PaymentPipelineError(err);
  };

  return runOnce(true);
};

export async function sendRefundClaimableBalance(
  destination: string,
  amount: string,
  memo: string,
  assetCode: string,
  assetIssuer?: string,
): Promise<string> {
  const connected = await checkWalletConnection();
  if (!connected) throw new Error('Wallet not connected');
  const seller = await getUserPublicKey();
  if (!seller) throw new Error('Could not get user public key');
  const account = await loadAccount(seller);
  const asset = assetCode === 'XLM'
    ? StellarSdk.Asset.native()
    : new StellarSdk.Asset(assetCode, assetIssuer!);
  const baseDestination = StellarSdk.StrKey.isValidMed25519PublicKey(destination)
    ? StellarSdk.extractBaseAddress(destination)
    : destination;
  const claimants = [
    new StellarSdk.Claimant(baseDestination, StellarSdk.Claimant.predicateUnconditional()),
  ];
  const transaction = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(StellarSdk.Operation.createClaimableBalance({ asset, amount, claimants }))
    .addMemo(StellarSdk.Memo.text(memo))
    .setTimeout(180)
    .build();
  const signedXdr = await signWalletTransaction(transaction.toXDR(), {
    networkPassphrase: NETWORK_PASSPHRASE,
    accountToSign: seller,
  });
  const signed = StellarSdk.TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  const result = await server.submitTransaction(signed as StellarSdk.Transaction);
  return result.hash;
}

/**
 * Fund a claimable balance for an invoice whose seller cannot receive the
 * asset yet (#1244). The payer signs and submits; the memo and the invoice
 * expiry bound the transaction, exactly like a direct payment.
 */
export async function sendClaimableBalance(params: {
  sellerPublicKey: string;
  amount: string;
  memo: string;
  assetCode: string;
  assetIssuer?: string;
  expiresAt: string;
  maxTime?: number;
}): Promise<string> {
  const connected = await checkWalletConnection();
  if (!connected) throw new Error('Wallet not connected');
  const payer = await getUserPublicKey();
  if (!payer) throw new Error('Could not get user public key');

  const account = await loadAccount(payer);
  const transaction = buildClaimableBalanceTransaction(
    {
      sourceAccount: account,
      payerPublicKey: payer,
      sellerPublicKey: params.sellerPublicKey,
      amount: params.amount,
      assetCode: params.assetCode,
      assetIssuer: params.assetIssuer,
      memo: params.memo,
      expiresAt: params.expiresAt,
      maxTime: params.maxTime,
    },
    NETWORK_PASSPHRASE,
  );

  const signed = await signWalletTransaction(transaction.toXDR(), {
    networkPassphrase: NETWORK_PASSPHRASE,
    accountToSign: payer,
  });
  const result = await server.submitTransaction(
    StellarSdk.TransactionBuilder.fromXDR(signed, NETWORK_PASSPHRASE) as StellarSdk.Transaction,
  );
  return result.hash;
}

/**
 * Claim a waiting balance (seller) or reclaim it (payer). `needsTrustline` adds
 * the `change_trust` operation the seller account may still be missing.
 */
export async function claimClaimableBalance(params: {
  balanceId: string;
  assetCode: string;
  assetIssuer?: string;
  amount: string;
  needsTrustline?: boolean;
}): Promise<string> {
  const connected = await checkWalletConnection();
  if (!connected) throw new Error('Wallet not connected');
  const claimant = await getUserPublicKey();
  if (!claimant) throw new Error('Could not get user public key');

  const account = await loadAccount(claimant);
  const transaction = buildClaimTransaction(
    {
      sourceAccount: account,
      balanceId: params.balanceId,
      assetCode: params.assetCode,
      assetIssuer: params.assetIssuer,
      amount: params.amount,
      needsTrustline: params.needsTrustline,
    },
    NETWORK_PASSPHRASE,
  );
  const signed = await signWalletTransaction(transaction.toXDR(), {
    networkPassphrase: NETWORK_PASSPHRASE,
    accountToSign: claimant,
  });
  const result = await server.submitTransaction(
    StellarSdk.TransactionBuilder.fromXDR(signed, NETWORK_PASSPHRASE) as StellarSdk.Transaction,
  );
  return result.hash;
}

/**
 * Get transaction details
 */
export const getTransaction = async (txHash: string): Promise<any> => {
  try {
    const transaction = await server.transactions().transaction(txHash).call();
    return transaction;
  } catch (error) {
    console.error('Error fetching transaction:', error);
    throw error;
  }
};

export async function getPathPaymentSpend(txHash: string, signal?: AbortSignal) {
  const url = new URL(`/transactions/${encodeURIComponent(txHash)}/operations`, HORIZON_URL);
  const response = await fetch(url, { signal, cache: 'no-store' });
  if (!response.ok) return null;
  const result = await response.json();
  const records = result?._embedded?.records;
  const payment = Array.isArray(records) && records.length === 1 ? records[0] : undefined;
  if (
    payment?.type !== 'path_payment_strict_receive' ||
    payment.transaction_successful !== true ||
    !amountToStroops(payment.source_amount)
  ) {
    return null;
  }
  const code = payment.source_asset_type === 'native' ? 'XLM' : payment.source_asset_code;
  if (typeof code !== 'string') return null;
  return {
    amount: String(payment.source_amount),
    code,
    issuer: payment.source_asset_issuer as string | undefined,
  };
}

/**
 * Check transaction status
 */
export const checkTransactionStatus = async (
  txHash: string,
): Promise<'success' | 'failed' | 'pending'> => {
  try {
    const tx = await getTransaction(txHash);
    return tx.successful ? 'success' : 'failed';
  } catch {
    return 'pending';
  }
};

/**
 * Stream payments for an account
 */
export const streamPayments = (publicKey: string, onPayment: (_payment: any) => void) => {
  // Shares the account's stream; resumes from the last record after a drop.
  return getAccountStreams().subscribe(publicKey, {
    filter: { direction: 'any', types: ['payment'] },
    onPayment: (event) => onPayment(event.record),
  });
};

/**
 * Format Stellar amount (remove trailing zeros)
 */
export const formatStellarAmount = (amount: string | number): string => {
  return parseFloat(amount.toString()).toString();
};

/**
 * Validate Stellar public key
 */
export const isValidPublicKey = (publicKey: string): boolean => {
  try {
    StellarSdk.Keypair.fromPublicKey(publicKey);
    return true;
  } catch {
    return false;
  }
};

export async function signWalletTransaction(
  envelope: string,
  options: { networkPassphrase: string; address?: string; accountToSign?: string },
) {
  const local = readLocalWallet();
  const address = options.address ?? options.accountToSign ?? (await getUserPublicKey());
  if (!address) throw new Error('Connect your wallet first');
  if (!local) {
    return (await getActiveWalletAdapter()).signTransaction(envelope, {
      networkPassphrase: options.networkPassphrase,
      address,
    });
  }
  if (options.networkPassphrase !== StellarSdk.Networks.STANDALONE) {
    throw new Error('The development wallet only signs for the local Stellar network');
  }
  const transaction = StellarSdk.TransactionBuilder.fromXDR(envelope, options.networkPassphrase);
  const source =
    transaction instanceof StellarSdk.FeeBumpTransaction
      ? transaction.feeSource
      : transaction.source;
  if (source !== local.publicKey()) {
    throw new Error('The local wallet does not own the transaction source');
  }
  transaction.sign(local);
  return transaction.toXDR();
}

/** Check the sponsor's envelope before requesting the payer's signature. */
export function verifySponsoredTrustlineEnvelope(
  xdr: string,
  hash: string,
  sponsor: string,
  payer: string,
  assetCode: string,
  assetIssuer: string,
) {
  const transaction = StellarSdk.TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
  if (
    !(transaction instanceof StellarSdk.Transaction) ||
    transaction.source !== payer ||
    transaction.hash().toString('hex') !== hash ||
    transaction.operations.length !== 3 ||
    transaction.memo.type !== 'none' ||
    Number(transaction.fee) !== Number(StellarSdk.BASE_FEE) * 3
  ) {
    throw new Error('Invalid sponsorship envelope.');
  }
  const [begin, trust, end] = transaction.operations;
  if (
    begin.type !== 'beginSponsoringFutureReserves' ||
    begin.source !== sponsor ||
    begin.sponsoredId !== payer ||
    trust.type !== 'changeTrust' ||
    (trust.source && trust.source !== payer) ||
    !(trust.line instanceof StellarSdk.Asset) ||
    trust.line.getCode() !== assetCode ||
    trust.line.getIssuer() !== assetIssuer ||
    end.type !== 'endSponsoringFutureReserves' ||
    (end.source && end.source !== payer)
  ) {
    throw new Error('The sponsorship does not match this trustline.');
  }
  const expires = Number(transaction.timeBounds?.maxTime);
  if (!Number.isFinite(expires) || expires <= Date.now() / 1000 || expires > Date.now() / 1000 + 150) {
    throw new Error('The sponsorship has expired or has invalid time bounds.');
  }
  const sponsorKey = StellarSdk.Keypair.fromPublicKey(sponsor);
  const signature = transaction.signatures.find((sig) =>
    sponsorKey.verify(transaction.hash(), sig.signature()),
  );
  if (!signature) throw new Error('The sponsor signature is missing.');
  return { transaction, signature: signature.signature().toString('base64') };
}

export async function openSponsoredTrustline(
  grant: { xdr: string; txHash: string; sponsor: string },
  payer: string,
  assetCode: string,
  assetIssuer: string,
) {
  const { transaction, signature } = verifySponsoredTrustlineEnvelope(
    grant.xdr,
    grant.txHash,
    grant.sponsor,
    payer,
    assetCode,
    assetIssuer,
  );
  const signedXdr = await signWalletTransaction(transaction.toXDR(), {
    networkPassphrase: NETWORK_PASSPHRASE,
    accountToSign: payer,
  });
  const signed = StellarSdk.TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  if (!(signed instanceof StellarSdk.Transaction) || signed.hash().toString('hex') !== grant.txHash) {
    throw new Error('The wallet changed the sponsorship envelope.');
  }
  const sponsorKey = StellarSdk.Keypair.fromPublicKey(grant.sponsor);
  if (!signed.signatures.some((sig) => sponsorKey.verify(signed.hash(), sig.signature()))) {
    signed.addSignature(grant.sponsor, signature);
  }
  const receipt = await server.submitTransaction(signed);
  if (!receipt.successful || receipt.hash !== grant.txHash) {
    throw new Error('Trustline confirmation failed.');
  }
  return receipt.hash;
}

/** Compare the available native balance with the extra trustline reserve. */
export async function getTrustlineReserveRisk(
  payer: string,
): Promise<'needs-sponsor' | 'self-funded' | 'needs-fee'> {
  const [account, ledgers] = await Promise.all([
    loadAccount(payer),
    server.ledgers().order('desc').limit(1).call(),
  ]);
  const reserve = BigInt(ledgers.records[0].base_reserve_in_stroops);
  const details = account as typeof account & { num_sponsoring?: number; num_sponsored?: number };
  const native = account.balances.find((line) => line.asset_type === 'native');
  if (
    !native ||
    !Number.isSafeInteger(details.num_sponsoring) ||
    !Number.isSafeInteger(details.num_sponsored) ||
    reserve <= 0n
  ) {
    throw new Error('Could not determine the wallet reserve.');
  }
  const stroops = (amount: string) => {
    const [whole, fraction = ''] = amount.split('.');
    return BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, '0'));
  };
  const entries =
    2 + account.subentry_count + Number(details.num_sponsoring) - Number(details.num_sponsored);
  const available =
    stroops(native.balance) - stroops(native.selling_liabilities ?? '0') - BigInt(entries) * reserve;
  const fee = BigInt(StellarSdk.BASE_FEE) * 3n;
  if (available < fee) return 'needs-fee';
  return available < fee + reserve ? 'needs-sponsor' : 'self-funded';
}

const stellarClient = {
  server,
  NETWORK_PASSPHRASE,
  checkWalletConnection,
  isWalletAllowed,
  requestWalletAccess,
  getUserPublicKey,
  loadAccount,
  getAccountBalance,
  checkAssetReadiness,
  isTestnetNetwork,
  hasEnoughXlmForFee,
  computeRequiredReserveXlm,
  requestFriendbotFunding,
  buildPaymentTransaction,
  buildFeeBumpPaymentTransaction,
  buildPayment,
  signPayment,
  submitPayment,
  confirmPayment,
  speedUpPendingPayment,
  sendPayment,
  sendClaimableBalance,
  claimClaimableBalance,
  getTransaction,
  checkTransactionStatus,
  streamPayments,
  formatStellarAmount,
  isValidPublicKey,
};

export default stellarClient;
