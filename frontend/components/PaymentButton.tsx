'use client';

import { t } from '@/lib/i18n/format';

import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import {
  sendPayment,
  confirmPayment,
  speedUpPendingPayment,
  sendClaimableBalance,
  checkWalletConnection,
  checkAssetReadiness,
  getTrustlineReserveRisk,
  openSponsoredTrustline,
  requestWalletAccess,
  getUserPublicKey,
  getAccountBalance,
  getPaymentPathQuotes,
  requestFriendbotFunding,
  isTestnetNetwork,
  isValidPublicKey,
  hasEnoughXlmForFee,
} from '@/lib/stellar';
import {
  useConfiguredNetwork,
  useNetworkMismatch,
  useWalletAddress,
  useWalletNetwork,
  useWalletStore,
} from '@/lib/store';
import { toast } from 'sonner';
import { Wallet, Loader2 } from 'lucide-react';
import {
  invoiceApi,
  requestFeeSponsorship,
  requestTrustlineSponsorship,
  confirmTrustlineSponsorship,
} from '@/lib/api';
import { getAssetByCode } from '@/lib/assets';
import { getPublicConfig } from '@/lib/config';
import { extractHorizonCode, mapHorizonError } from '@/lib/horizonErrorMap';
import { horizonStatus } from '@/lib/horizonStatus';
import { getInvoiceTimeBounds } from '@/lib/invoiceTimeBounds';
import { amountToStroops } from '@/lib/formatStroops';
import { getActiveWalletAdapter } from '@/lib/wallet/registry';
import {
  canBuildPayment,
  initialPayFlow,
  isBusy,
  payFlowReducer,
  type PayFlowEvent,
  type PayFlowMachine,
} from '@/lib/payFlow';
import {
  assetId,
  DEFAULT_SLIPPAGE_BPS,
  isQuoteStale,
  MAX_SLIPPAGE_BPS,
  pathSendMax,
  RequotePathPayment,
  type PathQuote,
} from '@/lib/pathPayment';
import { confirmEscrowCall, decodeEscrowError, simulateEscrowTransaction, type EscrowInvoice } from '@/lib/escrow';
import {
  computeTotalFeeStroops,
  FALLBACK_FEE_BIDS,
  getFeeStats,
  invalidateFeeStatsCache,
  nextFeeTier,
  stroopsToXlm,
  type FeeStatsResult,
  type FeeTier,
} from '@/lib/feeStats';
import {
  clearPendingPayment,
  loadPendingPayment,
  pendingPaymentStorageKey,
  withActivePaymentInvoiceId,
  type PendingPaymentRecord,
} from '@/lib/pendingPayment';

const DEFAULT_STUCK_PENDING_THRESHOLD_MS = 15_000;

interface PaymentButtonProps {
  destination: string;
  amount: string;
  memo: string;
  assetCode?: string;
  assetIssuer?: string;
  invoiceId?: string;
  sponsorshipEnabled?: boolean;
  /** The server can sponsor this invoice payment's network fee (#1241). */
  feeSponsorshipEnabled?: boolean;
  /** Invoice expiry; the payment transaction is bound to it. */
  expiresAt?: string | Date;
  walletAddress?: string | null;
  payerName?: string;
  payerEmail?: string;
  escrow?: EscrowInvoice;
  /**
   * Parent-owned busy state (for example an in-flight manual verification).
   * While true the pay control is not clickable.
   */
  disabled?: boolean;
  onSuccess?: (_txHash: string) => void;
  onError?: (_error: unknown) => void;
  /** Controlled pay-flow machine owned by the page (#1271). */
  flow?: PayFlowMachine;
  dispatchFlow?: (_event: PayFlowEvent) => void;
  /** Explorer base URL for the recoverable-verification retry link. */
  explorerBaseUrl?: string;
  /** Elapsed ms before offering a speed-up fee bump on a still-pending payment (#1240). */
  stuckPendingThresholdMs?: number;
}

const PAY_TOAST_ID = 'payment-flow';

const FEE_TIER_LABELS: Record<FeeTier, string> = {
  low: 'Low',
  typical: 'Typical',
  high: 'High',
};

function isInsufficientFeeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const typed = error as { kind?: unknown; horizonCode?: unknown };
  if (typed.kind === 'InsufficientFee' || typed.horizonCode === 'tx_insufficient_fee') {
    return true;
  }
  return extractHorizonCode(error) === 'tx_insufficient_fee';
}

export default function PaymentButton({
  destination,
  amount,
  memo,
  assetCode = 'XLM',
  assetIssuer,
  invoiceId,
  sponsorshipEnabled = false,
  feeSponsorshipEnabled = false,
  expiresAt,
  walletAddress,
  payerName,
  payerEmail,
  escrow,
  disabled = false,
  onSuccess,
  onError,
  flow: controlledFlow,
  dispatchFlow: controlledDispatch,
  explorerBaseUrl = 'https://stellar.expert/explorer/public',
  stuckPendingThresholdMs = DEFAULT_STUCK_PENDING_THRESHOLD_MS,
}: PaymentButtonProps) {
  const [offerSponsorship, setOfferSponsorship] = useState(false);
  // Offered when the seller cannot hold the asset yet (op_no_trust).
  const [offerClaimable, setOfferClaimable] = useState(false);
  const [creatingClaimable, setCreatingClaimable] = useState(false);
  const [sponsoring, setSponsoring] = useState(false);
  const [sponsoredTrustline, setSponsoredTrustline] = useState(false);
  // The pay flow is an explicit machine (#1271): once a hash is submitted,
  // no state re-enables building a second payment. The button starts
  // payable; the page owns loading/not-found for the invoice itself.
  const [internalFlow, internalDispatch] = useReducer(payFlowReducer, {
    ...initialPayFlow,
    state: 'payable' as const,
  });
  const flow = controlledFlow ?? internalFlow;
  const flowRef = useRef(flow);
  const submittedAtByHash = useRef(new Map<string, number>());
  flowRef.current = flow;
  const dispatch = useCallback(
    (event: PayFlowEvent) => {
      flowRef.current = payFlowReducer(flowRef.current, event);
      if (controlledDispatch) controlledDispatch(event);
      else internalDispatch(event);
    },
    [controlledDispatch],
  );
  const loading = isBusy(flow);
  const verifying = flow.state === 'verifying';
  const settled = flow.state === 'settled';
  const verifyFailed = flow.state === 'error-recoverable' && flow.context.submittedTxHash !== null;
  const [feeBumpEnabled, setFeeBumpEnabled] = useState(false);
  const [feeSource, setFeeSource] = useState('');
  const offerFunding = flow.state === 'needs-funding';
  const [funding, setFunding] = useState(false);
  const fundingError = offerFunding ? flow.context.error : null;
  // Wallet/network state comes from the single wallet store (#1264); the
  // shared watcher keeps it current instead of a per-component interval.
  const walletNetwork = useWalletNetwork();
  const configuredNetwork = useConfiguredNetwork();
  const networkMismatch = useNetworkMismatch();
  const storeWalletAddress = useWalletAddress();
  const effectiveWalletAddress = walletAddress ?? storeWalletAddress;
  // The registry starts on the Freighter adapter; the effect below swaps in
  // the active adapter's name once one is chosen.
  const [walletName, setWalletName] = useState('Freighter');
  const [quotes, setQuotes] = useState<PathQuote[]>([]);
  const [selectedAsset, setSelectedAsset] = useState('');
  const [slippageBps, setSlippageBps] = useState(DEFAULT_SLIPPAGE_BPS);
  const [quoteStatus, setQuoteStatus] = useState('');
  const [refreshCount, setRefreshCount] = useState(0);
  const [escrowFees, setEscrowFees] = useState<{
    resourceFee: string;
    inclusionFee: string;
    totalFee: string;
    tokenAmount?: string;
  } | null>(null);
  const escrowSetupPending = Boolean(escrow && !escrow.escrowCreateTxHash);
  const quoteRequest = useRef<AbortController | undefined>();
  const activeQuote = quotes.find((quote) => assetId(quote.source) === selectedAsset);

  useEffect(() => {
    let cancelled = false;
    void getActiveWalletAdapter()
      .then((adapter) => {
        if (!cancelled) setWalletName(adapter.name);
      })
      .catch((error) => console.error('Could not load the active wallet adapter:', error));
    return () => {
      cancelled = true;
    };
  }, []);

  // Live fee statistics and tier selection (#1240)
  const [feeStats, setFeeStats] = useState<FeeStatsResult | null>(null);
  const [feeTier, setFeeTier] = useState<FeeTier>('typical');
  const [needsTrustlineOp, setNeedsTrustlineOp] = useState(false);
  const [insufficientFeeError, setInsufficientFeeError] = useState<string | null>(null);
  const [pendingToSpeedUp, setPendingToSpeedUp] = useState<PendingPaymentRecord | null>(null);
  const [speedingUp, setSpeedingUp] = useState(false);
  const resumedInvoiceRef = useRef<string | null>(null);

  const issuer = assetIssuer || getAssetByCode(assetCode)?.issuer;
  const timeBounds = expiresAt ? getInvoiceTimeBounds(expiresAt) : undefined;
  const canQuote =
    !!effectiveWalletAddress &&
    !networkMismatch &&
    !settled &&
    !loading &&
    !verifying &&
    (!timeBounds || timeBounds.ok) &&
    (assetCode === 'XLM' || !!issuer);

  // Fetch live fee statistics for fee display before the wallet prompt (#1240).
  useEffect(() => {
    let cancelled = false;
    const loadStats = async () => {
      const stats = await getFeeStats({ horizonUrl: getPublicConfig().horizonUrl });
      if (!cancelled) {
        setFeeStats(stats);
      }
    };
    void loadStats();
    return () => {
      cancelled = true;
    };
  }, [assetCode, issuer]);

  // Estimate whether a non-native payment will include a changeTrust operation.
  useEffect(() => {
    let cancelled = false;
    if (!effectiveWalletAddress || assetCode === 'XLM' || !issuer || selectedAsset) {
      setNeedsTrustlineOp(false);
      return;
    }
    void Promise.resolve(checkAssetReadiness(effectiveWalletAddress, assetCode, issuer, amount))
      .then((readiness) => {
        if (!cancelled) setNeedsTrustlineOp(readiness === 'no-trustline');
      })
      .catch(() => {
        if (!cancelled) setNeedsTrustlineOp(false);
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveWalletAddress, assetCode, issuer, amount, selectedAsset]);

  const operationCount = needsTrustlineOp ? 2 : 1;
  const activeBids = feeStats?.bids ?? FALLBACK_FEE_BIDS;
  const chosenPerOpStroops = activeBids[feeTier];
  const chosenTotalFeeStroops = computeTotalFeeStroops(chosenPerOpStroops, operationCount);
  const displayFeeXlm = stroopsToXlm(chosenTotalFeeStroops);

  // Quotes and fee-bump/sponsorship inputs are tied to the paying account:
  // an account switch resets them so nothing from the previous account is
  // reused.
  const previousPayerRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    setQuotes([]);
    setSelectedAsset('');
    setQuoteStatus('');
    setFeeBumpEnabled(false);
    setFeeSource('');
    setOfferSponsorship(false);
    setSponsoredTrustline(false);
    // A genuine account switch resets an unsubmitted funding attempt; the
    // flow machine owns that state now. Adopting the wallet mid-payment
    // (null -> address during pay()) must not reset a busy flow.
    const previousPayer = previousPayerRef.current;
    previousPayerRef.current = effectiveWalletAddress ?? null;
    if (
      previousPayer !== undefined &&
      previousPayer !== null &&
      previousPayer !== effectiveWalletAddress &&
      !isBusy(flowRef.current) &&
      flowRef.current.context.submittedTxHash === null
    ) {
      dispatch({ type: 'WALLET_CHANGED', wallet: effectiveWalletAddress ?? null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveWalletAddress, assetCode, issuer, amount]);

  useEffect(() => {
    if (!canQuote || !effectiveWalletAddress) return;
    const request = async () => {
      quoteRequest.current?.abort();
      const controller = new AbortController();
      quoteRequest.current = controller;
      try {
        const next = await getPaymentPathQuotes(effectiveWalletAddress, assetCode, issuer, amount, controller.signal);
        if (!controller.signal.aborted) {
          setQuotes(next);
          setQuoteStatus(next.length ? '' : 'No alternative payment quotes are currently available.');
        }
      } catch {
        if (!controller.signal.aborted) setQuoteStatus('Could not refresh payment quotes.');
      }
    };
    const debounce = window.setTimeout(() => void request(), 300);
    const interval = window.setInterval(() => void request(), 15_000);
    return () => {
      window.clearTimeout(debounce);
      window.clearInterval(interval);
      quoteRequest.current?.abort();
    };
  }, [canQuote, effectiveWalletAddress, assetCode, issuer, amount, selectedAsset, refreshCount]);

  const verifySubmitted = useCallback(
    async (txHash: string, submittedAt?: number) => {
      const sentAt = submittedAtByHash.current.get(txHash) ?? submittedAt ?? Date.now();
      submittedAtByHash.current.set(txHash, sentAt);
      dispatch({ type: 'VERIFY_STARTED', txHash });
      toast.loading(t('ui.verifying.payment.00a55a'), { id: PAY_TOAST_ID });
      try {
        let result: Awaited<ReturnType<typeof invoiceApi.verify>>;
        let delayMs = 500;
        while (true) {
          try {
            result = await invoiceApi.verify(invoiceId!, txHash, { payerName, payerEmail, submittedAt: sentAt });
            if (result.success) break;
            if (result.code !== 'TX_PENDING_INGESTION' || Date.now() - sentAt >= 30_000) {
              throw Object.assign(new Error(result.error), { response: { data: result } });
            }
          } catch (error) {
            const code = (error as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
            if (code !== 'TX_PENDING_INGESTION' || Date.now() - sentAt >= 30_000) throw error;
            await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, 30_000 - (Date.now() - sentAt))));
            delayMs = Math.min(delayMs * 2, 3_000);
          }
        }
        const verified = result.data;
        if (invoiceId) {
          clearPendingPayment(invoiceId);
        }
        setPendingToSpeedUp(null);
        dispatch({
          type: 'VERIFY_SUCCEEDED',
          partiallyPaid:
            verified?.status === 'PENDING' && Number(verified?.receivedAmount ?? 0) > 0,
        });
        toast.success(t('ui.payment.verified.911fd0'), {
          id: PAY_TOAST_ID,
          description: `TX: ${txHash.slice(0, 8)}...${txHash.slice(-8)}`,
        });
        onSuccess?.(txHash);
      } catch (error) {
        console.error('Verification failed:', error);
        // Recoverable: the payment may have landed, so building stays locked
        // and the retry re-verifies the same hash (#1271).
        dispatch({
          type: 'VERIFY_FAILED',
          message:
            'Payment sent but verification failed. Retry verification with the same transaction hash.',
        });
        toast.warning(t('ui.payment.sent.but.verification.failed.3e75e9'), {
          id: PAY_TOAST_ID,
          description: 'Retry verification below; do not pay again.',
        });
      }
    },
    [dispatch, invoiceId, onSuccess, payerEmail, payerName],
  );

  // Resume a persisted pending payment on page load at the confirm stage,
  // then call verify with NO second wallet prompt (#1239).
  const resumePending = useCallback(
    async (pending: PendingPaymentRecord, signal?: AbortSignal) => {
      if (!invoiceId || typeof confirmPayment !== 'function') return;
      dispatch({ type: 'TX_SUBMITTED', txHash: pending.txHash });
      const confirmed = await confirmPayment(pending, {
        resubmitOnMissing: true,
        signal,
        onStillPending: (elapsedMs) => {
          const totalElapsed = elapsedMs + Math.max(0, Date.now() - pending.createdAt);
          if (totalElapsed >= stuckPendingThresholdMs && pending.innerSignedXdr) {
            void getFeeStats({
              horizonUrl: getPublicConfig().horizonUrl,
              forceRefresh: true,
            }).then((fresh) => {
              setFeeStats(fresh);
              if (
                pending.feePerOpStroops !== undefined &&
                pending.feePerOpStroops < fresh.bids.typical
              ) {
                setPendingToSpeedUp(pending);
              }
            });
          }
        },
      });
      if (signal?.aborted) return;

      if (confirmed.ok) {
        setPendingToSpeedUp(null);
        await verifySubmitted(confirmed.value.txHash);
        return;
      }

      if (confirmed.error.kind === 'Expired') {
        clearPendingPayment(invoiceId);
        setPendingToSpeedUp(null);
        dispatch({ type: 'TX_EXPIRED' });
        toast.error(confirmed.error.message, { id: PAY_TOAST_ID });
      } else if (confirmed.error.kind !== 'SubmitTimeout') {
        clearPendingPayment(invoiceId);
        setPendingToSpeedUp(null);
        dispatch({ type: 'TX_FAILED', message: confirmed.error.message });
        toast.error(confirmed.error.message, { id: PAY_TOAST_ID });
      }
    },
    [dispatch, invoiceId, stuckPendingThresholdMs, verifySubmitted],
  );

  useEffect(() => {
    if (!invoiceId || settled || flowRef.current.state === 'voided' || flowRef.current.state === 'expired') {
      return;
    }
    if (resumedInvoiceRef.current === invoiceId) return;
    const pending = loadPendingPayment(invoiceId);
    if (!pending) return;

    resumedInvoiceRef.current = invoiceId;
    const controller = new AbortController();
    void resumePending(pending, controller.signal);
    return () => {
      controller.abort();
    };
  }, [invoiceId, settled, resumePending]);

  // Cross-tab awareness: if another tab submits a payment for this invoice,
  // resume confirming it instead of allowing a second payment (#1239 edge case).
  useEffect(() => {
    if (!invoiceId) return;
    const storageKey = pendingPaymentStorageKey(invoiceId);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== storageKey || !event.newValue) return;
      if (flowRef.current.context.submittedTxHash) return;
      const pending = loadPendingPayment(invoiceId);
      if (pending) {
        resumedInvoiceRef.current = invoiceId;
        void resumePending(pending);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [invoiceId, resumePending]);

  /**
   * A fresh testnet account with no XLM cannot pay the network fee (or the
   * reserve of a new trustline); that is a funding problem, not an invoice bug.
   */
  const needsTestnetFunding = async (
    feeStroops: number = chosenTotalFeeStroops,
  ): Promise<boolean> => {
    if (!isTestnetNetwork()) {
      return false;
    }

    try {
      const publicKey = await getUserPublicKey();
      if (!publicKey) {
        return false;
      }

      const balances = await getAccountBalance(publicKey);
      const xlmBalance = balances.find((balance) => balance.assetCode === 'XLM')?.balance;
      const extraReserveXlm = needsTrustlineOp ? 0.5 : 0;
      return !hasEnoughXlmForFee(xlmBalance, {
        totalFeeStroops: feeStroops,
        requiredReserveXlm: extraReserveXlm,
      });
    } catch (error) {
      // A balance lookup must never block the payment attempt itself.
      console.error('Could not check XLM balance:', error);
      return false;
    }
  };

  const pay = async (
    checkFeeBalance: boolean,
    feeOverride?: { feeTier?: FeeTier; feePerOpStroops?: number },
  ) => {
    if (
      !canBuildPayment(flowRef.current) &&
      !['needs-funding', 'building'].includes(flowRef.current.state)
    ) {
      return;
    }
    // Check if another tab already persisted a pending payment for this invoice.
    if (invoiceId) {
      const existingPending = loadPendingPayment(invoiceId);
      if (existingPending) {
        await resumePending(existingPending);
        return;
      }
    }

    const bounds = expiresAt ? getInvoiceTimeBounds(expiresAt) : undefined;
    if (bounds && !bounds.ok) {
      toast.error(bounds.message, { id: PAY_TOAST_ID });
      return;
    }
    const feeSourceAccount = feeSource.trim();
    if (feeBumpEnabled && !isValidPublicKey(feeSourceAccount)) {
      toast.error(t('ui.enter.a.valid.fee.source.account.f6d75e'));
      return;
    }

    const effectiveTier = feeOverride?.feeTier ?? feeTier;
    const effectivePerOp = feeOverride?.feePerOpStroops ?? activeBids[effectiveTier];
    const effectiveTotalFee = computeTotalFeeStroops(effectivePerOp, operationCount);

    setInsufficientFeeError(null);
    setPendingToSpeedUp(null);
    dispatch({ type: 'BUILD_STARTED' });
    // The account this payment is started from. If the extension switches
    // accounts mid-payment, verification of the already-sent transaction
    // still proceeds, but balance refreshes and account-scoped UI must not
    // be attributed to the new account.
    let payerAtStart = useWalletStore.getState().address;
    try {
      // Explicit recheck through the single store (deduplicated with the
      // watcher) rather than a private network query.
      await useWalletStore.getState().refreshWallet({ force: true });
      const wallet = useWalletStore.getState();
      dispatch({ type: 'NETWORK_CHANGED', mismatch: wallet.networkMismatch });
      if (wallet.networkMismatch) {
        dispatch({ type: 'BUILD_FAILED', message: 'Network mismatch' });
        toast.error(
          `Network mismatch: wallet is on ${wallet.walletNetwork}, but the API is configured for ${wallet.configuredNetwork}.`,
        );
        return;
      }
      const connected = await checkWalletConnection();
      if (!connected) {
        const allowed = await requestWalletAccess();
        if (!allowed) {
          dispatch({ type: 'BUILD_FAILED', message: 'Access denied' });
          toast.error(t('ui.access.denied.64343a'));
          return;
        }
      }
      // Access granted in the pay flow adopts the wallet into the store.
      await useWalletStore.getState().syncConnectedWallet();
      payerAtStart = useWalletStore.getState().address ?? payerAtStart;

      if (
        checkFeeBalance &&
        !feeBumpEnabled &&
        !feeSponsorshipEnabled &&
        (await needsTestnetFunding(effectiveTotalFee))
      ) {
        dispatch({ type: 'NEEDS_FUNDING' });
        return;
      }
      if (escrow) {
        if (!escrow.escrowCreateTxHash) {
          const message = t('ui.escrow.setup.blockedMessage');
          dispatch({ type: 'BUILD_FAILED', message });
          toast.error(message, { id: PAY_TOAST_ID });
          return;
        }
        toast.loading('Simulating escrow funding...', { id: PAY_TOAST_ID });
        const simulated = await simulateEscrowTransaction(escrow, 'fund');
        setEscrowFees({
          resourceFee: simulated.resourceFee,
          inclusionFee: simulated.inclusionFee,
          totalFee: simulated.totalFee,
          tokenAmount: simulated.tokenAmount,
        });
        if (!feeBumpEnabled && !feeSponsorshipEnabled) {
          const feePayer = await getUserPublicKey();
          if (feePayer) {
            const balances = await getAccountBalance(feePayer);
            const xlm = Number(balances.find((entry) => entry.assetCode === 'XLM')?.balance ?? 0);
            const requiredXlm = Number(simulated.totalFee) / 10_000_000;
            if (!Number.isFinite(xlm) || xlm < requiredXlm) {
              const message = 'Not enough XLM to pay the escrow network fee.';
              dispatch({ type: 'BUILD_FAILED', message });
              toast.error(message, { id: PAY_TOAST_ID });
              return;
            }
          }
        }
        dispatch({ type: 'SIGNATURE_REQUESTED' });
        toast.loading(t('ui.confirm.in.wallet.8f5f53'), { id: PAY_TOAST_ID });
        // Simulate -> assemble -> sign -> submit through Soroban RPC and poll
        // for confirmation. A stale footprint is re-simulated once.
        const submitted = await confirmEscrowCall(simulated, escrow, 'fund', walletAddress ?? undefined);
        setEscrowFees({
          resourceFee: submitted.resourceFee,
          inclusionFee: submitted.inclusionFee,
          totalFee: submitted.totalFee,
          tokenAmount: submitted.tokenAmount,
        });
        dispatch({ type: 'SUBMIT_STARTED' });
        dispatch({ type: 'TX_SUBMITTED', txHash: submitted.hash });
        if (invoiceId) {
          // The same verify endpoint checks the Soroban funding event for the
          // invoice key, token and amount, and moves the invoice to ESCROWED.
          await verifySubmitted(submitted.hash);
        } else {
          dispatch({ type: 'VERIFY_STARTED', txHash: submitted.hash });
          dispatch({ type: 'VERIFY_SUCCEEDED', partiallyPaid: false });
          toast.success('Escrow funded', {
            id: PAY_TOAST_ID,
            description: `TX: ${submitted.hash.slice(0, 8)}...${submitted.hash.slice(-8)}`,
          });
          onSuccess?.(submitted.hash);
        }
        return;
      }

      // Without a trustline the payer cannot receive the invoice asset path; when
      // this deployment sponsors reserves, offer that instead of failing on-chain.
      if (sponsorshipEnabled && !selectedAsset && invoiceId && issuer && assetCode !== 'XLM') {
        const payer = await getUserPublicKey();
        if (payer && (await checkAssetReadiness(payer, assetCode, issuer, amount)) === 'no-trustline') {
          const risk = await getTrustlineReserveRisk(payer);
          dispatch({ type: 'BUILD_FAILED', message: 'Trustline required' });
          if (risk === 'needs-sponsor') {
            setOfferSponsorship(true);
          } else if (risk === 'needs-fee') {
            toast.error(t('sponsor.needsFee'), { id: PAY_TOAST_ID });
          } else {
            toast.error(t('sponsor.selfFunded', { asset: assetCode }), { id: PAY_TOAST_ID });
          }
          return;
        }
      }
      let quote = activeQuote;
      if (selectedAsset && !quote) {
        throw new RequotePathPayment('The selected asset no longer has a quote. Refresh quotes.');
      }
      if (quote && isQuoteStale(quote)) {
        const refreshed = await getPaymentPathQuotes(
          quote.payer,
          assetCode,
          issuer,
          amount,
          AbortSignal.timeout(8_000),
        );
        const freshQuote = refreshed.find((candidate) => assetId(candidate.source) === selectedAsset);
        setQuotes(refreshed);
        if (
          !freshQuote ||
          BigInt(amountToStroops(freshQuote.sourceAmount)!) >
            BigInt(amountToStroops(quote.sourceAmount)!)
        ) {
          throw new RequotePathPayment('The quote changed. Review it before trying again.');
        }
        quote = freshQuote;
      }
      dispatch({ type: 'SIGNATURE_REQUESTED' });
      toast.loading(t('ui.confirm.in.wallet.8f5f53'), { id: PAY_TOAST_ID });
      const maxTime = bounds?.ok ? bounds.maxTime : undefined;
      // A manual fee source wins; otherwise an opted-in invoice asks the server.
      const sponsorInvoiceId = feeSponsorshipEnabled && !feeBumpEnabled ? invoiceId : undefined;
      const basePaymentOptions = feeBumpEnabled
        ? { feeSource: feeSourceAccount }
        : sponsorInvoiceId
          ? {
              sponsorFee: (innerXdr: string, payer: string) =>
                requestFeeSponsorship(sponsorInvoiceId, innerXdr, payer),
            }
          : undefined;
      const hasExplicitFeeChoice =
        effectiveTier !== 'typical' || feeOverride?.feePerOpStroops !== undefined;
      const paymentOptions = hasExplicitFeeChoice
        ? {
            ...basePaymentOptions,
            feeTier: effectiveTier,
            ...(feeOverride?.feePerOpStroops !== undefined
              ? { feePerOpStroops: feeOverride.feePerOpStroops }
              : {}),
          }
        : basePaymentOptions;

      const txHash = await withActivePaymentInvoiceId(invoiceId, () =>
        quote
          ? sendPayment(destination, amount, memo, assetCode, issuer, {
              maxTime,
              ...paymentOptions,
              pathPayment: { quote, slippageBps },
            })
          : maxTime !== undefined && paymentOptions
            ? sendPayment(destination, amount, memo, assetCode, issuer, maxTime, paymentOptions)
            : sendPayment(destination, amount, memo, assetCode, issuer, paymentOptions ?? maxTime),
      );
      dispatch({ type: 'SUBMIT_STARTED' });
      dispatch({ type: 'TX_SUBMITTED', txHash });
      if (invoiceId) {
        await verifySubmitted(txHash, Date.now());
      } else {
        // No invoice to settle: the control is re-enterable for a new payment.
        dispatch({ type: 'VERIFY_STARTED', txHash });
        dispatch({ type: 'VERIFY_SUCCEEDED', partiallyPaid: true });
        toast.success(t('ui.payment.successful.8ea238'), {
          id: PAY_TOAST_ID,
          description: `TX: ${txHash.slice(0, 8)}...${txHash.slice(-8)}`,
        });
        onSuccess?.(txHash);
      }

      if (useWalletStore.getState().address !== payerAtStart && payerAtStart) {
        toast.warning(
          'Wallet account switched during payment. The payment was sent from the previous account.',
        );
      }
      // Payment event: refresh balances (deduplicated in the store).
      void useWalletStore.getState().refreshBalances({ force: true });
    } catch (error: any) {
      // Nothing was submitted (no hash), so returning to payable is safe.
      if (flowRef.current.context.submittedTxHash === null) {
        dispatch({ type: 'BUILD_FAILED', message: error?.message ?? 'Payment failed' });
      }
      if (error instanceof RequotePathPayment) {
        setQuoteStatus(error.message);
        setRefreshCount((count) => count + 1);
        toast.warning(error.message, { id: PAY_TOAST_ID });
        return;
      }
      // The seller cannot receive the asset yet: offer a claimable balance so
      // the payer can still complete their side now (#1244).
      if (error?.name === 'DestinationCannotReceiveError' && invoiceId) {
        setOfferClaimable(true);
        toast.info(error.message, { id: PAY_TOAST_ID });
        return;
      }
      if (isInsufficientFeeError(error)) {
        const mapped = mapHorizonError('tx_insufficient_fee').message;
        setInsufficientFeeError(mapped);
      }
      if (onError) {
        onError(error);
      } else {
        toast.error(t('ui.payment.failed.b1e8e7'), {
          id: PAY_TOAST_ID,
          description: escrow ? decodeEscrowError(error) : horizonStatus(error) || error.message || 'Try again',
        });
      }
    }
  };

  const handleRebuildWithHigherFee = async () => {
    invalidateFeeStatsCache();
    const fresh = await getFeeStats({
      horizonUrl: getPublicConfig().horizonUrl,
      forceRefresh: true,
    });
    setFeeStats(fresh);
    const bumpedTier = nextFeeTier(feeTier);
    if (bumpedTier) {
      setFeeTier(bumpedTier);
      await pay(true, { feeTier: bumpedTier, feePerOpStroops: fresh.bids[bumpedTier] });
    } else {
      const bumpedFee = Math.min(
        fresh.maxFeeStroops,
        Math.max(fresh.bids.high, chosenPerOpStroops * 2),
      );
      await pay(true, { feeTier: 'high', feePerOpStroops: bumpedFee });
    }
  };

  const handleSpeedUpPending = async () => {
    if (!pendingToSpeedUp || speedingUp || typeof speedUpPendingPayment !== 'function') return;
    setSpeedingUp(true);
    try {
      invalidateFeeStatsCache();
      const fresh = await getFeeStats({
        horizonUrl: getPublicConfig().horizonUrl,
        forceRefresh: true,
      });
      setFeeStats(fresh);
      const result = await speedUpPendingPayment(pendingToSpeedUp, {
        feeSource: feeBumpEnabled ? feeSource.trim() : undefined,
        targetFeePerOpStroops: fresh.bids.high,
      });
      if (!result.ok) {
        toast.error(result.error.message, { id: PAY_TOAST_ID });
        return;
      }
      setPendingToSpeedUp(null);
      if (invoiceId) {
        await verifySubmitted(result.value.txHash);
      } else {
        onSuccess?.(result.value.txHash);
      }
    } finally {
      setSpeedingUp(false);
    }
  };

  const handleSponsorTrustline = async () => {
    if (!invoiceId || !issuer || !sponsorshipEnabled || sponsoring) return;
    setSponsoring(true);
    try {
      await useWalletStore.getState().refreshWallet({ force: true });
      if (useWalletStore.getState().networkMismatch) throw new Error(t('sponsor.networkMismatch'));
      const payer = await getUserPublicKey();
      if (!payer) throw new Error(t('sponsor.connectFirst'));
      const grant = await requestTrustlineSponsorship(invoiceId, payer);
      const hash = await openSponsoredTrustline(grant, payer, assetCode, issuer);
      setSponsoredTrustline(true);
      setOfferSponsorship(false);
      void useWalletStore.getState().refreshBalances({ force: true });
      toast.success(t('sponsor.openedToast'));
      try {
        await confirmTrustlineSponsorship(invoiceId, hash);
      } catch {
        // The confirmed on-chain grant can be reconciled by hash later.
      }
    } catch (error: any) {
      toast.error(error.response?.data?.error || error.message || t('sponsor.failed'));
    } finally {
      setSponsoring(false);
    }
  };

  /**
   * Fund a claimable balance instead of a direct payment. The invoice memo and
   * expiry bound it, and the invoice moves to CLAIMABLE once the server checks
   * the claimant structure.
   */
  const handleClaimablePayment = async () => {
    if (!invoiceId || creatingClaimable) return;
    const bounds = expiresAt ? getInvoiceTimeBounds(expiresAt) : undefined;
    if (bounds && !bounds.ok) {
      toast.error(bounds.message, { id: PAY_TOAST_ID });
      return;
    }
    setCreatingClaimable(true);
    dispatch({ type: 'BUILD_STARTED' });
    try {
      await useWalletStore.getState().refreshWallet({ force: true });
      if (useWalletStore.getState().networkMismatch) {
        dispatch({ type: 'BUILD_FAILED', message: 'Network mismatch' });
        return;
      }
      dispatch({ type: 'SIGNATURE_REQUESTED' });
      const expiry = expiresAt
        ? new Date(expiresAt).toISOString()
        : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const txHash = await sendClaimableBalance({
        sellerPublicKey: destination,
        amount,
        memo,
        assetCode,
        assetIssuer,
        expiresAt: expiry,
        maxTime: bounds?.ok ? bounds.maxTime : undefined,
      });
      dispatch({ type: 'SUBMIT_STARTED' });
      dispatch({ type: 'TX_SUBMITTED', txHash });
      dispatch({ type: 'VERIFY_STARTED', txHash });
      await invoiceApi.verifyClaimable(invoiceId, txHash);
      dispatch({ type: 'VERIFY_SUCCEEDED', claimable: true });
      setOfferClaimable(false);
      toast.success(t('claimable.created'), {
        id: PAY_TOAST_ID,
        description: `TX: ${txHash.slice(0, 8)}...${txHash.slice(-8)}`,
      });
      onSuccess?.(txHash);
    } catch (error: any) {
      if (flowRef.current.context.submittedTxHash === null) {
        dispatch({ type: 'BUILD_FAILED', message: error?.message ?? 'Claimable payment failed' });
      }
      toast.error(error?.message ?? 'Claimable payment failed', { id: PAY_TOAST_ID });
    } finally {
      setCreatingClaimable(false);
    }
  };

  const handlePayment = () => {
    void pay(true);
  };

  const handleFriendbotFunding = async () => {
    setFunding(true);
    try {
      const publicKey = await getUserPublicKey();
      if (!publicKey) {
        throw new Error('Could not get user public key');
      }

      await requestFriendbotFunding(publicKey);
      void useWalletStore.getState().refreshBalances({ force: true });
      dispatch({ type: 'FUNDING_SUCCEEDED' });
      // Skip the balance check on the retry: Horizon may lag behind Friendbot.
      await pay(false);
    } catch (error) {
      console.error('Friendbot funding error:', error);
      dispatch({
        type: 'FUNDING_FAILED',
        message: 'Friendbot could not fund this account. Try again in a moment.',
      });
    } finally {
      setFunding(false);
    }
  };

  const nextTierForRetry = nextFeeTier(feeTier);

  return (
    <div>
      {networkMismatch && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 p-3 mb-4 text-sm text-red-800"
        >
          Network mismatch: wallet is on {walletNetwork}, but the API is configured for{' '}
          {configuredNetwork}.
        </div>
      )}
      {assetCode !== 'XLM' && issuer && !activeQuote && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4">
          <p className="text-sm text-amber-800 font-semibold mb-1">
            Paying with {assetCode}
            {isTestnetNetwork() ? ' (testnet)' : ''}
          </p>
          <p className="text-xs text-amber-700 break-all">
            Your {walletName} wallet needs a {assetCode} trustline to issuer {issuer} and at least{' '}
            {amount} {assetCode}. Without it the payment cannot go through.
          </p>
        </div>
      )}
      {offerSponsorship && (
        <div className="rounded-lg border border-gray-200 p-3 mb-4" role="status">
          <p className="text-sm mb-2">{t('sponsor.offer', { asset: assetCode })}</p>
          <button
            type="button"
            className="btn btn-outline w-full"
            onClick={handleSponsorTrustline}
            disabled={sponsoring || loading || networkMismatch || disabled}
          >
            {sponsoring ? t('sponsor.opening') : t('sponsor.open')}
          </button>
        </div>
      )}
      {sponsoredTrustline && (
        <p role="status" className="text-sm text-green-700 mb-3">
          {t('sponsor.opened', { asset: assetCode })}
        </p>
      )}
      {(quotes.length > 0 || selectedAsset) && (
        <div className="mb-4 space-y-3 rounded-lg border border-gray-200 p-4">
          <label className="block text-sm font-medium">
            {t('ui.pay.with.86b62e')}
            <select
              className="input mt-1 w-full"
              value={selectedAsset}
              disabled={loading}
              onChange={(event) => setSelectedAsset(event.target.value)}
            >
              <option value="">Invoice asset · {assetCode}</option>
              {!activeQuote && selectedAsset && (
                <option value={selectedAsset}>{t('ui.selected.quote.unavailable.533570')}</option>
              )}
              {quotes.map((quote) => (
                <option key={assetId(quote.source)} value={assetId(quote.source)}>
                  {assetId(quote.source)}
                </option>
              ))}
            </select>
          </label>
          {activeQuote && (
            <>
              <p>
                {t('ui.estimated.spend.c3f570')}{' '}
                <b>
                  {activeQuote.sourceAmount} {activeQuote.source.getCode()}
                </b>
              </p>
              <p>
                Rate {Number(activeQuote.sourceAmount) / Number(amount)}{' '}
                {activeQuote.source.getCode()} per {assetCode}
              </p>
              <p>
                Path{' '}
                {[activeQuote.source, ...activeQuote.path, activeQuote.destination]
                  .map((asset) => asset.getCode())
                  .join(' → ')}
              </p>
              <p>
                {t('ui.seller.receives.exactly.2a419f')}{' '}
                <b>
                  {amount} {assetCode}
                </b>
                .
              </p>
              <label className="block text-sm">
                Max slippage in basis points (0–{MAX_SLIPPAGE_BPS})
                <input
                  type="number"
                  className="input mt-1"
                  min={0}
                  max={MAX_SLIPPAGE_BPS}
                  step={1}
                  value={slippageBps}
                  disabled={loading}
                  onChange={(event) =>
                    setSlippageBps(
                      Math.min(MAX_SLIPPAGE_BPS, Math.max(0, Math.trunc(Number(event.target.value) || 0))),
                    )
                  }
                />
              </label>
              <p>
                Maximum spend {pathSendMax(activeQuote.sourceAmount, slippageBps)}{' '}
                {activeQuote.source.getCode()}
              </p>
            </>
          )}
          <button
            type="button"
            className="text-sm underline"
            onClick={() => setRefreshCount((count) => count + 1)}
            disabled={loading}
          >
            {t('ui.refresh.quote.63b7a5')}
          </button>
          {quoteStatus && (
            <p role="status" className="text-sm">
              {quoteStatus}
            </p>
          )}
        </div>
      )}
      {offerClaimable && (
        <div className="rounded-lg border border-sky-200 bg-sky-50 p-3 mb-4" role="status">
          <p className="text-sm text-sky-900 mb-2">{t('claimable.offer')}</p>
          <button
            type="button"
            className="btn btn-outline w-full"
            onClick={handleClaimablePayment}
            disabled={creatingClaimable || networkMismatch || disabled}
          >
            {creatingClaimable ? t('claimable.creating') : t('claimable.action')}
          </button>
        </div>
      )}
      {timeBounds && !timeBounds.ok && (
        <p
          role="alert"
          className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3 mb-4"
        >
          {timeBounds.message}
        </p>
      )}
      {escrowSetupPending && (
        <p role="status" className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4">
          {t('ui.escrow.setup.pendingButton')}
        </p>
      )}
      {escrow && escrowFees && (
        <div className="mb-4 rounded-lg border border-cyan-200 bg-cyan-50 p-3 text-sm">
          <p><b>Escrow token amount:</b> {amount} {assetCode}{escrowFees.tokenAmount ? ` (${escrowFees.tokenAmount} token stroops)` : ''}</p>
          <p><b>Resource fee:</b> {escrowFees.resourceFee} stroops</p>
          <p><b>Inclusion fee:</b> {escrowFees.inclusionFee} stroops</p>
          <p><b>Total network fee:</b> {escrowFees.totalFee} stroops</p>
        </div>
      )}
      {isTestnetNetwork() && offerFunding && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4" role="status">
          <p className="text-sm text-amber-800 mb-3">
            {t('ui.this.account.has.no.xlm.to.pay.the.network.fee.r.1eeea2')}
          </p>
          <button
            type="button"
            onClick={handleFriendbotFunding}
            disabled={funding}
            aria-busy={funding}
            className="btn btn-outline w-full flex items-center justify-center gap-2"
          >
            {funding ? (
              <>
                <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
                {t('ui.requesting.test.xlm.86c3dd')}
              </>
            ) : (
              'Get test XLM from Friendbot'
            )}
          </button>
          {fundingError && (
            <p role="alert" className="text-sm text-red-700 mt-3">
              {fundingError}
            </p>
          )}
        </div>
      )}

      {/* Live network fee pricing and tier selector (#1240) */}
      <div className="mb-4 rounded-lg border border-gray-200 bg-gray-50 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <span className="text-xs font-medium text-gray-700">{t('pay.fee.estimated')}</span>
          <span
            data-testid="network-fee-xlm"
            className="font-mono text-xs font-semibold text-gray-900"
          >
            {displayFeeXlm} XLM
          </span>
        </div>
        <div role="radiogroup" aria-label={t('pay.fee.speedLabel')} className="grid grid-cols-3 gap-2 mb-2">
          {(['low', 'typical', 'high'] as FeeTier[]).map((tier) => {
            const tierTotalXlm = stroopsToXlm(
              computeTotalFeeStroops(activeBids[tier], operationCount),
            );
            const selected = feeTier === tier;
            return (
              <button
                key={tier}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={loading || settled}
                onClick={() => setFeeTier(tier)}
                className={`rounded-md border px-2 py-1.5 text-xs text-center transition ${
                  selected
                    ? 'border-cyan-600 bg-cyan-50 font-semibold text-cyan-900'
                    : 'border-gray-200 bg-white text-gray-700 hover:bg-gray-100'
                }`}
              >
                <span className="block">{FEE_TIER_LABELS[tier]}</span>
                <span className="block font-mono text-[11px] text-gray-600">
                  {tierTotalXlm} XLM
                </span>
              </button>
            );
          })}
        </div>
        {feeStats?.isFallback && (
          <p
            data-testid="fee-fallback-notice"
            className="text-xs text-amber-800 mb-2"
          >
            {t('pay.fee.fallbackNotice')}
          </p>
        )}

        {feeSponsorshipEnabled && (
          <p className="mb-3 text-sm text-green-800">{t('sponsor.fee.notice')}</p>
        )}
        <label className="flex items-start gap-3 text-sm font-medium text-gray-900">
          <input
            type="checkbox"
            checked={feeBumpEnabled}
            onChange={(event) => setFeeBumpEnabled(event.target.checked)}
            className="mt-1 h-4 w-4 rounded border-gray-300"
          />
          <span>
            {t('ui.another.account.pays.the.network.fee.58871b')}
            <span className="mt-1 block text-xs font-normal text-gray-600">
              {t('ui.fee.bump.this.payment.the.fee.source.account.mus.7a1f30')}
            </span>
          </span>
        </label>

        {feeBumpEnabled && (
          <div className="mt-3">
            <label
              htmlFor="fee-source-account"
              className="mb-1 block text-xs font-medium text-gray-700"
            >
              {t('ui.fee.source.account.132014')}
            </label>
            <input
              id="fee-source-account"
              type="text"
              value={feeSource}
              onChange={(event) => setFeeSource(event.target.value)}
              placeholder={t('ui.g.36b6ba')}
              className="input font-mono text-xs"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        )}
      </div>

      {insufficientFeeError && (
        <div
          role="alert"
          data-testid="insufficient-fee-alert"
          className="rounded-lg border border-amber-200 bg-amber-50 p-3 mb-4 text-sm text-amber-900"
        >
          <p className="font-semibold mb-1">{insufficientFeeError}</p>
          <button
            type="button"
            onClick={() => void handleRebuildWithHigherFee()}
            disabled={loading}
            className="btn btn-outline mt-2 text-xs"
          >
            {nextTierForRetry
              ? `Retry with ${FEE_TIER_LABELS[nextTierForRetry]} fee`
              : 'Retry with higher fee'}
          </button>
        </div>
      )}

      {pendingToSpeedUp && (
        <div
          role="status"
          data-testid="speed-up-payment-banner"
          className="rounded-lg border border-amber-200 bg-amber-50 p-3 mb-4 text-sm text-amber-900"
        >
          <p className="font-semibold mb-1">
            {t('pay.fee.stuckNotice')}
          </p>
          <button
            type="button"
            onClick={() => void handleSpeedUpPending()}
            disabled={speedingUp}
            className="btn btn-outline mt-2 text-xs"
          >
            {speedingUp ? t('pay.fee.speedingUp') : t('pay.fee.speedUp')}
          </button>
        </div>
      )}

      {verifyFailed && flow.context.submittedTxHash && (
        <div
          role="alert"
          className="rounded-lg border border-amber-200 bg-amber-50 p-3 mb-4 text-sm text-amber-900"
        >
          <p className="font-semibold mb-1">{t('ui.payment.sent.but.verification.failed.3e75e9')}</p>
          <p className="mb-2">{t('ui.do.not.pay.again.retry.verification.with.the.sam.86148e')}</p>
          <code className="block break-all text-xs mb-2">{flow.context.submittedTxHash}</code>
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              className="btn btn-outline"
              onClick={() => {
                dispatch({ type: 'RETRY_VERIFY' });
                void verifySubmitted(flow.context.submittedTxHash!);
              }}
            >
              {t('ui.retry.verification.a113d8')}
            </button>
            <a
              className="underline"
              href={`${explorerBaseUrl}/tx/${flow.context.submittedTxHash}`}
              target="_blank"
              rel="noreferrer"
            >
              {t('ui.view.transaction.8349b5')}
            </a>
          </div>
        </div>
      )}
      <button
        type="button"
        onClick={handlePayment}
        disabled={
          !canBuildPayment(flow) ||
          sponsoring ||
          disabled ||
          escrowSetupPending ||
          networkMismatch ||
          (timeBounds !== undefined && !timeBounds.ok)
        }
        aria-busy={loading}
        className="btn btn-primary w-full flex items-center justify-center gap-2 text-lg py-4"
      >
        {loading ? (
          <>
            <Loader2 aria-hidden="true" className="w-5 h-5 animate-spin" />
            {t('ui.processing.272bc0')}
          </>
        ) : (
          <>
            <Wallet aria-hidden="true" className="w-5 h-5" />
            {t('ui.pay.with.wallet.adapter', { wallet: walletName })}
          </>
        )}
      </button>
    </div>
  );
}
