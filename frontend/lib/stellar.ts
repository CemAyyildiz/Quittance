import * as StellarSdk from '@stellar/stellar-sdk';
import {
  isConnected,
  getPublicKey,
  signTransaction,
  isAllowed,
  setAllowed,
  getNetworkDetails,
} from '@stellar/freighter-api';
import { hasAssetTrustline } from './assets';
import { getPublicConfig } from './config';
import { readLocalWallet } from './dev-wallet';
import {
  createHorizonPaymentSource,
  getSharedAccountStreamManager,
  type AccountStreamManager,
} from './account-stream-manager';
import { amountToStroops } from './formatStroops';
import {
  buildClaimTransaction,
  buildClaimableBalanceTransaction,
} from './claimable';
import { findPathQuotes, isPathQuoteFailure, isQuoteStale, pathSendMax, RequotePathPayment, type PathQuote } from './pathPayment';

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
  STELLAR_NETWORK === 'LOCAL' ? new URL('/friendbot', HORIZON_URL).href : 'https://friendbot.stellar.org';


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

export type WalletNetwork = 'TESTNET' | 'PUBLIC' | 'LOCAL' | 'UNKNOWN';

export const getConfiguredNetwork = (): Exclude<WalletNetwork, 'UNKNOWN'> => getPublicConfig().network;

export const isTestnetNetwork = (): boolean => getConfiguredNetwork() === 'TESTNET';

export const hasEnoughXlmForFee = (
  balance: string | number | null | undefined,
): boolean => {
  const amount = typeof balance === 'number' ? balance : Number(balance);
  return Number.isFinite(amount) && amount >= MIN_XLM_FOR_FEE;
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
    const details = await getNetworkDetails();
    const passphrase = details.networkPassphrase?.trim();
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
): boolean =>
  walletNetwork !== 'UNKNOWN' && walletNetwork !== configuredNetwork;

/**
 * Check if Freighter wallet is available and connected
 */
export const checkWalletConnection = async (): Promise<boolean> => {
  if (readLocalWallet()) return true;
  try {
    return await isConnected();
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
    return await isAllowed();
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
    await setAllowed();
    return await isAllowed();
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
    const publicKey = await getPublicKey();
    return publicKey;
  } catch (error) {
    console.error('Error getting public key:', error);
    return null;
  }
};

/**
 * Load account from Stellar network
 */
export const loadAccount = async (
  publicKey: string
): Promise<StellarSdk.Horizon.AccountResponse> => {
  return await server.loadAccount(publicKey);
};

/**
 * Get account balance
 */
export const getAccountBalance = async (
  publicKey: string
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
  amount?: string
): AssetReadiness => {
  const line = balances.find(
    (balance: any) =>
      balance.asset_code === assetCode && balance.asset_issuer === assetIssuer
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
 * for a non-native asset. Used to guide USDC payers before Freighter fails.
 */
export const checkAssetReadiness = async (
  publicKey: string,
  assetCode: string,
  assetIssuer: string,
  amount?: string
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
  maxTime?: number
): StellarSdk.Transaction => {
  if (assetCode !== 'XLM' && !assetIssuer) {
    throw new Error(`An issuer is required for ${assetCode} payments.`);
  }

  const asset =
    assetCode === 'XLM'
      ? StellarSdk.Asset.native()
      : new StellarSdk.Asset(assetCode, assetIssuer);

  const builder = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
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
      })
    );
  }

  builder
    .addOperation(
      StellarSdk.Operation.payment({
        destination,
        asset,
        amount,
      })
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
  payer: string, code: string, issuer: string | undefined, amount: string, signal?: AbortSignal,
) => findPathQuotes(HORIZON_URL, payer, code === 'XLM' ? StellarSdk.Asset.native() : new StellarSdk.Asset(code, issuer),
  amount, BigInt(StellarSdk.BASE_FEE), signal);

export function buildPathPaymentTransaction(
  account: StellarSdk.Horizon.AccountResponse, destination: string, amount: string, memo: string,
  quote: PathQuote, slippageBps: number, maxTime?: number,
) {
  const sendMax = pathSendMax(quote.sourceAmount, slippageBps);
  if (BigInt(amountToStroops(sendMax)!) > quote.available) {
    throw new RequotePathPayment('The selected balance cannot cover the spending limit. Lower slippage or choose another asset.');
  }
  const quoteExpiry = Math.floor(quote.quotedAt / 1000) + 60;
  return new StellarSdk.TransactionBuilder(account, { fee: StellarSdk.BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(StellarSdk.Operation.pathPaymentStrictReceive({
      sendAsset: quote.source, sendMax, destination, destAsset: quote.destination, destAmount: amount, path: quote.path,
    }))
    .addMemo(StellarSdk.Memo.text(memo))
    .setTimebounds(0, Math.min(maxTime ?? quoteExpiry, quoteExpiry))
    .build();
}

/** Validity of a payment offered for fee sponsorship; the server accepts at most 300 s. */
export const FEE_SPONSOR_WINDOW_SECONDS = 120;

export interface SendPaymentOptions {
  pathPayment?: { quote: PathQuote; slippageBps: number };
  /** Account that pays the network fee by wrapping the payment in a fee bump. */
  feeSource?: string;
  /**
   * Asks the server to wrap the signed payment in a sponsor-paid fee bump.
   * Resolving to undefined submits the payment with payer-paid fees.
   */
  sponsorFee?: (innerTransactionXdr: string, payer: string) => Promise<string | undefined>;
  /** Invoice expiry in unix seconds; bounds the payment transaction. */
  maxTime?: number;
}

/**
 * Wrap an already-built inner payment transaction in a fee-bump transaction.
 * The fee source only pays the network fee; the inner transaction keeps its
 * own source account, operations, and memo.
 */
export const buildFeeBumpPaymentTransaction = (
  innerTransaction: StellarSdk.Transaction,
  feeSource: string
): StellarSdk.FeeBumpTransaction => {
  return StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
    feeSource,
    StellarSdk.BASE_FEE,
    innerTransaction,
    NETWORK_PASSPHRASE
  );
};

/**
 * Send payment with memo. A manual fee source signs a fee-bump envelope; an
 * opted-in invoice can instead request a server-sponsored fee bump.
 *
 * The sixth argument accepts either the invoice expiry in unix seconds (the
 * original calling convention) or an options object carrying both the expiry
 * and an optional fee source.
 */
export const sendPayment = async (
  destination: string,
  amount: string,
  memo: string,
  assetCode: string = 'XLM',
  assetIssuer?: string,
  maxTimeOrOptions?: number | SendPaymentOptions,
  extraOptions?: SendPaymentOptions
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
  try {
    const feeSourceOption = options;

    // Check wallet connection
    const connected = await checkWalletConnection();
    if (!connected) {
      throw new Error('Wallet not connected');
    }

    // Get user public key
    const userPublicKey = await getUserPublicKey();
    if (!userPublicKey) {
      throw new Error('Could not get user public key');
    }

    // Load account
    let account;
    try {
      account = await loadAccount(userPublicKey);
    } catch (error: any) {
      if (error.message?.includes('Not Found') || error.response?.status === 404) {
        throw new Error('Account not funded. Please get test XLM from Stellar Laboratory first.');
      }
      throw error;
    }

    // Existing trustlines with insufficient balances should still fail with
    // clear guidance. Missing trustlines are opened in the transaction below.
    if (!options.pathPayment && assetCode !== 'XLM' && assetIssuer) {
      const readiness = getAssetReadiness(
        account.balances as any[],
        assetCode,
        assetIssuer,
        amount
      );
      if (readiness === 'insufficient-balance') {
        throw new Error(
          `Insufficient ${assetCode} balance to send ${amount} ${assetCode}. Fund your wallet with testnet ${assetCode}, then try again.`
        );
      }
    }

    let transaction: StellarSdk.Transaction;
    if (options.pathPayment) {
      const { quote, slippageBps } = options.pathPayment;
      const invoiceAsset = assetCode === 'XLM' ? StellarSdk.Asset.native() : new StellarSdk.Asset(assetCode, assetIssuer);
      if (quote.payer !== userPublicKey || !quote.destination.equals(invoiceAsset) ||
          amountToStroops(quote.destinationAmount) !== amountToStroops(amount) || isQuoteStale(quote)) {
        throw new RequotePathPayment('The quote changed or expired. Refresh the quote before signing.');
      }
      transaction = buildPathPaymentTransaction(account, destination, amount, memo, quote, slippageBps, maxTime);
    } else {
      transaction = buildPaymentTransaction(account, destination, amount, memo, assetCode, assetIssuer, maxTime);
    }

    // The fee source pays the fee but is not the payer: sign the inner
    // payment with the payer first, then wrap and sign with the fee source.
    const feeSource = feeSourceOption?.feeSource?.trim();
    const signedTxXdr = await signWalletTransaction(transaction.toXDR(), {
      networkPassphrase: NETWORK_PASSPHRASE,
      ...(feeSource || sponsored ? { accountToSign: userPublicKey } : {}),
    });

    let submitTx: StellarSdk.Transaction | StellarSdk.FeeBumpTransaction =
      StellarSdk.TransactionBuilder.fromXDR(signedTxXdr, NETWORK_PASSPHRASE);

    if (sponsored && options.sponsorFee && submitTx instanceof StellarSdk.Transaction) {
      const inner: StellarSdk.Transaction = submitTx;
      const sponsoredXdr = await options.sponsorFee(inner.toXDR(), userPublicKey).catch(() => undefined);
      if (sponsoredXdr) {
        const bump = StellarSdk.TransactionBuilder.fromXDR(sponsoredXdr, NETWORK_PASSPHRASE);
        // Only submit the sponsor's envelope when it wraps the payment the payer signed.
        if (bump instanceof StellarSdk.FeeBumpTransaction && bump.innerTransaction.hash().equals(inner.hash())) {
          submitTx = bump;
        }
      }
    }

    if (feeSource) {
      if (!(submitTx instanceof StellarSdk.Transaction)) {
        throw new Error('A fee bump can only wrap a regular payment transaction.');
      }

      const feeBumpTx = buildFeeBumpPaymentTransaction(submitTx, feeSource);
      const signedFeeBumpXdr = await signWalletTransaction(feeBumpTx.toXDR(), {
        networkPassphrase: NETWORK_PASSPHRASE,
        accountToSign: feeSource,
      });

      submitTx = StellarSdk.TransactionBuilder.fromXDR(
        signedFeeBumpXdr,
        NETWORK_PASSPHRASE
      );
    }

    // Submit to network
    const result = await server.submitTransaction(submitTx as any);

    console.log('Payment successful:', result.hash);
    return result.hash;
  } catch (error: any) {
    if (options.pathPayment && isPathQuoteFailure(error)) {
      throw new RequotePathPayment('The exchange rate moved. Refresh the quote before trying again.');
    }
    if (error instanceof RequotePathPayment) throw error;
    console.error('Payment error:', error);
    if (assetCode !== 'XLM') {
      const opCodes: string[] =
        error?.response?.data?.extras?.result_codes?.operations || [];
      // Payer-side no_trust is caught above, so this one is the destination's.
      // The pay flow turns this into an offer to use a claimable balance.
      if (opCodes.includes('op_no_trust')) {
        throw new DestinationCannotReceiveError(
          `The destination account has no ${assetCode} trustline, so it cannot receive ${assetCode} yet.`
        );
      }
      if (opCodes.includes('op_underfunded')) {
        throw new Error(
          `Insufficient ${assetCode} balance to send ${amount} ${assetCode}.`
        );
      }
    }
    throw new Error(error.message || 'Payment failed');
  }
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
  if (payment?.type !== 'path_payment_strict_receive' || payment.transaction_successful !== true ||
      !amountToStroops(payment.source_amount)) return null;
  const code = payment.source_asset_type === 'native' ? 'XLM' : payment.source_asset_code;
  if (typeof code !== 'string') return null;
  return { amount: String(payment.source_amount), code, issuer: payment.source_asset_issuer as string | undefined };
}

/**
 * Check transaction status
 */
export const checkTransactionStatus = async (
  txHash: string
): Promise<'success' | 'failed' | 'pending'> => {
  try {
    const tx = await getTransaction(txHash);
    return tx.successful ? 'success' : 'failed';
  } catch (error) {
    return 'pending';
  }
};

/**
 * Stream payments for an account
 */
export const streamPayments = (
  publicKey: string,
  onPayment: (payment: any) => void
) => {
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

export default {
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
  requestFriendbotFunding,
  buildPaymentTransaction,
  buildFeeBumpPaymentTransaction,
  sendPayment,
  sendClaimableBalance,
  claimClaimableBalance,
  getTransaction,
  checkTransactionStatus,
  streamPayments,
  formatStellarAmount,
  isValidPublicKey,
};

export async function signWalletTransaction(envelope: string, options: NonNullable<Parameters<typeof signTransaction>[1]>) {
  const local = readLocalWallet();
  if (!local) return signTransaction(envelope, options);
  if (options.networkPassphrase !== StellarSdk.Networks.STANDALONE) {
    throw new Error('The development wallet only signs for the local Stellar network');
  }
  const transaction = StellarSdk.TransactionBuilder.fromXDR(envelope, options.networkPassphrase);
  const source = transaction instanceof StellarSdk.FeeBumpTransaction ? transaction.feeSource : transaction.source;
  if (source !== local.publicKey()) throw new Error('The local wallet does not own the transaction source');
  transaction.sign(local);
  return transaction.toXDR();
}

/** Check the sponsor's envelope before requesting the payer's signature. */
export function verifySponsoredTrustlineEnvelope(
  xdr: string, hash: string, sponsor: string, payer: string, assetCode: string, assetIssuer: string,
) {
  const transaction = StellarSdk.TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
  if (!(transaction instanceof StellarSdk.Transaction) || transaction.source !== payer ||
      transaction.hash().toString('hex') !== hash || transaction.operations.length !== 3 ||
      transaction.memo.type !== 'none' || Number(transaction.fee) !== Number(StellarSdk.BASE_FEE) * 3) {
    throw new Error('Invalid sponsorship envelope.');
  }
  const [begin, trust, end] = transaction.operations;
  if (begin.type !== 'beginSponsoringFutureReserves' || begin.source !== sponsor || begin.sponsoredId !== payer ||
      trust.type !== 'changeTrust' || (trust.source && trust.source !== payer) ||
      !(trust.line instanceof StellarSdk.Asset) || trust.line.getCode() !== assetCode || trust.line.getIssuer() !== assetIssuer ||
      end.type !== 'endSponsoringFutureReserves' || (end.source && end.source !== payer)) {
    throw new Error('The sponsorship does not match this trustline.');
  }
  const expires = Number(transaction.timeBounds?.maxTime);
  if (!Number.isFinite(expires) || expires <= Date.now() / 1000 || expires > Date.now() / 1000 + 150) {
    throw new Error('The sponsorship has expired or has invalid time bounds.');
  }
  const sponsorKey = StellarSdk.Keypair.fromPublicKey(sponsor);
  const signature = transaction.signatures.find((sig) => sponsorKey.verify(transaction.hash(), sig.signature()));
  if (!signature) throw new Error('The sponsor signature is missing.');
  return { transaction, signature: signature.signature().toString('base64') };
}

export async function openSponsoredTrustline(
  grant: { xdr: string; txHash: string; sponsor: string },
  payer: string, assetCode: string, assetIssuer: string,
) {
  const { transaction, signature } = verifySponsoredTrustlineEnvelope(
    grant.xdr, grant.txHash, grant.sponsor, payer, assetCode, assetIssuer,
  );
  const signedXdr = await signWalletTransaction(transaction.toXDR(), {
    networkPassphrase: NETWORK_PASSPHRASE, accountToSign: payer,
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
  if (!receipt.successful || receipt.hash !== grant.txHash) throw new Error('Trustline confirmation failed.');
  return receipt.hash;
}

/** Compare the available native balance with the extra trustline reserve. */
export async function getTrustlineReserveRisk(payer: string): Promise<'needs-sponsor' | 'self-funded' | 'needs-fee'> {
  const [account, ledgers] = await Promise.all([loadAccount(payer), server.ledgers().order('desc').limit(1).call()]);
  const reserve = BigInt(ledgers.records[0].base_reserve_in_stroops);
  const details = account as typeof account & { num_sponsoring?: number; num_sponsored?: number };
  const native = account.balances.find(line => line.asset_type === 'native');
  if (!native || !Number.isSafeInteger(details.num_sponsoring) || !Number.isSafeInteger(details.num_sponsored) || reserve <= 0n) {
    throw new Error('Could not determine the wallet reserve.');
  }
  const stroops = (amount: string) => {
    const [whole, fraction = ''] = amount.split('.');
    return BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, '0'));
  };
  const entries = 2 + account.subentry_count + Number(details.num_sponsoring) - Number(details.num_sponsored);
  const available = stroops(native.balance) - stroops(native.selling_liabilities ?? '0') - BigInt(entries) * reserve;
  const fee = BigInt(StellarSdk.BASE_FEE) * 3n;
  if (available < fee) return 'needs-fee';
  return available < fee + reserve ? 'needs-sponsor' : 'self-funded';
}
