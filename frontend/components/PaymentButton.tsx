'use client';

import { useEffect, useRef, useState } from 'react';
import {
  sendPayment,
  sendClaimablePayment,
  checkWalletConnection,
  requestWalletAccess,
  getWalletNetwork,
  getConfiguredNetwork,
  getNetworkMismatch,
  getUserPublicKey,
  getAccountBalance,
  getPaymentPathQuotes,
  requestFriendbotFunding,
  isTestnetNetwork,
  isValidPublicKey,
  hasEnoughXlmForFee,
  type WalletNetwork,
} from '@/lib/stellar';
import { toast } from 'sonner';
import { Wallet, Loader2 } from 'lucide-react';
import { invoiceApi } from '@/lib/api';
import { getAssetByCode } from '@/lib/assets';
import { horizonStatus } from '@/lib/horizonStatus';
import { getInvoiceTimeBounds } from '@/lib/invoiceTimeBounds';
import { amountToStroops } from '@/lib/formatStroops';
import { assetId, DEFAULT_SLIPPAGE_BPS, isQuoteStale, MAX_SLIPPAGE_BPS, pathSendMax, RequotePathPayment, type PathQuote } from '@/lib/pathPayment';
import { getActiveWalletAdapter } from '@/lib/wallet/registry';

interface PaymentButtonProps {
  destination: string;
  amount: string;
  memo: string;
  assetCode?: string;
  assetIssuer?: string;
  invoiceId?: string;
  feeSponsorshipEnabled?: boolean;
  /** Invoice expiry; the payment transaction is bound to it. */
  expiresAt?: string | Date;
  walletAddress?: string | null;
  payerName?: string;
  payerEmail?: string;
  /**
   * Parent-owned busy state (for example an in-flight manual verification).
   * While true the pay control is not clickable.
   */
  disabled?: boolean;
  onSuccess?: (txHash: string) => void;
  onError?: (error: unknown) => void;
}

const PAY_TOAST_ID = 'payment-flow';

export default function PaymentButton({
  destination,
  amount,
  memo,
  assetCode = 'XLM',
  assetIssuer,
  invoiceId,
  feeSponsorshipEnabled = false,
  expiresAt,
  walletAddress,
  payerName,
  payerEmail,
  disabled = false,
  onSuccess,
  onError,
}: PaymentButtonProps) {
  const [loading, setLoading] = useState(false);
  const [verifying, setVerifying] = useState(false);
  // A verified payment has settled the invoice; paying again would duplicate it.
  const [settled, setSettled] = useState(false);
  const [feeBumpEnabled, setFeeBumpEnabled] = useState(false);
  const [feeSource, setFeeSource] = useState('');
  const [offerFunding, setOfferFunding] = useState(false);
  const [funding, setFunding] = useState(false);
  const [fundingError, setFundingError] = useState<string | null>(null);
  const [claimableOffer, setClaimableOffer] = useState(false);
  const [claimableLoading, setClaimableLoading] = useState(false);
  const [walletNetwork, setWalletNetwork] = useState<WalletNetwork>('UNKNOWN');
  const [walletName, setWalletName] = useState('Freighter');
  const [networkMismatch, setNetworkMismatch] = useState(false);
  const configuredNetwork = getConfiguredNetwork();
  const networkUnconfirmed = Boolean(walletAddress) && walletNetwork === 'UNKNOWN';
  const [quotes, setQuotes] = useState<PathQuote[]>([]);
  const [selectedAsset, setSelectedAsset] = useState('');
  const [slippageBps, setSlippageBps] = useState(DEFAULT_SLIPPAGE_BPS);
  const [quoteStatus, setQuoteStatus] = useState('');
  const [refreshCount, setRefreshCount] = useState(0);
  const quoteRequest = useRef<AbortController | undefined>();
  const activeQuote = quotes.find(quote => assetId(quote.source) === selectedAsset);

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

  useEffect(() => {
    let cancelled = false;
    const recheckNetwork = async () => {
      const wallet = await getWalletNetwork();
      if (!cancelled) {
        setWalletNetwork(wallet);
        setNetworkMismatch(getNetworkMismatch(wallet, configuredNetwork));
      }
    };
    void recheckNetwork();
    const interval = window.setInterval(recheckNetwork, 500);
    window.addEventListener('focus', recheckNetwork);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener('focus', recheckNetwork);
    };
  }, [configuredNetwork]);

  const issuer = assetIssuer || getAssetByCode(assetCode)?.issuer;
  const timeBounds = expiresAt ? getInvoiceTimeBounds(expiresAt) : undefined;
  const canQuote = !!walletAddress && !networkMismatch && !settled && !loading && !verifying &&
    !networkUnconfirmed && (!timeBounds || timeBounds.ok) && (assetCode === 'XLM' || !!issuer);

  useEffect(() => {
    setQuotes([]);
    setSelectedAsset('');
    setQuoteStatus('');
  }, [walletAddress, assetCode, issuer, amount]);

  useEffect(() => {
    if (!canQuote || !walletAddress) return;
    const request = async () => {
      quoteRequest.current?.abort();
      const controller = new AbortController();
      quoteRequest.current = controller;
      try {
        const next = await getPaymentPathQuotes(walletAddress, assetCode, issuer, amount, controller.signal);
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
  }, [canQuote, walletAddress, assetCode, issuer, amount, selectedAsset, refreshCount]);

  /**
   * A fresh testnet account with no XLM cannot pay the network fee; that is a
   * funding problem, not an invoice bug. Only native XLM is checked here, so a
   * USDC trustline/balance problem keeps its existing guidance.
   */
  const needsTestnetFunding = async (): Promise<boolean> => {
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
      return !hasEnoughXlmForFee(xlmBalance);
    } catch (error) {
      // A balance lookup must never block the payment attempt itself.
      console.error('Could not check XLM balance:', error);
      return false;
    }
  };

  const pay = async (checkFeeBalance: boolean) => {
    const bounds = expiresAt ? getInvoiceTimeBounds(expiresAt) : undefined;
    if (bounds && !bounds.ok) {
      toast.error(bounds.message, { id: PAY_TOAST_ID });
      return;
    }

    const feeSourceAccount = feeSource.trim();
    if (feeBumpEnabled && !isValidPublicKey(feeSourceAccount)) {
      toast.error('Enter a valid fee source account');
      return;
    }

    setLoading(true);
    setOfferFunding(false);
    setFundingError(null);
    try {
      const liveWalletNetwork = await getWalletNetwork();
      const mismatch = getNetworkMismatch(liveWalletNetwork, configuredNetwork);
      setWalletNetwork(liveWalletNetwork);
      setNetworkMismatch(mismatch);
      if (liveWalletNetwork === 'UNKNOWN') {
        toast.error('The selected wallet cannot confirm its Stellar network. Choose a wallet with a confirmed network.');
        return;
      }
      if (mismatch) {
        toast.error(
          `Network mismatch: wallet is on ${liveWalletNetwork}, but the API is configured for ${configuredNetwork}.`,
        );
        return;
      }
      const connected = await checkWalletConnection();
      if (!connected) {
        const allowed = await requestWalletAccess();
        if (!allowed) {
          toast.error('Access denied');
          return;
        }
      }

      if (checkFeeBalance && !feeBumpEnabled && !feeSponsorshipEnabled && (await needsTestnetFunding())) {
        setOfferFunding(true);
        return;
      }

      let quote = activeQuote;
      if (selectedAsset && !quote) throw new RequotePathPayment('The selected asset no longer has a quote. Refresh quotes.');
      if (quote && isQuoteStale(quote)) {
        const refreshed = await getPaymentPathQuotes(quote.payer, assetCode, issuer, amount, AbortSignal.timeout(8_000));
        const freshQuote = refreshed.find(candidate => assetId(candidate.source) === selectedAsset);
        setQuotes(refreshed);
        if (!freshQuote || BigInt(amountToStroops(freshQuote.sourceAmount)!) > BigInt(amountToStroops(quote.sourceAmount)!)) {
          throw new RequotePathPayment('The quote changed. Review it before trying again.');
        }
        quote = freshQuote;
      }

      toast.loading('Confirm in wallet...', { id: PAY_TOAST_ID });
      const maxTime = bounds?.ok ? bounds.maxTime : undefined;
      const paymentOptions = {
        ...(feeBumpEnabled ? { feeSource: feeSourceAccount } : {}),
        ...(feeSponsorshipEnabled && !feeBumpEnabled && invoiceId ? { sponsorInvoiceId: invoiceId } : {}),
      };
      const txHash = quote
        ? await sendPayment(destination, amount, memo, assetCode, issuer, {
            maxTime,
            ...paymentOptions,
            pathPayment: { quote, slippageBps },
          })
        : maxTime !== undefined
          ? await sendPayment(destination, amount, memo, assetCode, issuer, maxTime, paymentOptions)
          : Object.keys(paymentOptions).length > 0
            ? await sendPayment(destination, amount, memo, assetCode, issuer, paymentOptions)
            : await sendPayment(destination, amount, memo, assetCode, issuer);

      if (invoiceId) {
        toast.loading('Verifying payment...', { id: PAY_TOAST_ID });
        // Hold the pay control from the moment verification starts until it
        // finishes, so a slow response cannot allow a second submission.
        setVerifying(true);
        try {
          await invoiceApi.verify(invoiceId, txHash, {
            payerName,
            payerEmail,
          });
          // Verified: the invoice is settled, so the control stays disabled.
          setSettled(true);
          toast.success('Payment verified', {
            id: PAY_TOAST_ID,
            description: `TX: ${txHash.slice(0, 8)}...${txHash.slice(-8)}`,
          });
        } catch (error) {
          console.error('Verification failed:', error);
          toast.warning('Payment sent but verification failed', {
            id: PAY_TOAST_ID,
            description: 'Refresh the page or wait for status to update',
          });
        } finally {
          // A failed verification (caught above) re-enables the control.
          setVerifying(false);
        }
      } else {
        toast.success('Payment successful', {
          id: PAY_TOAST_ID,
          description: `TX: ${txHash.slice(0, 8)}...${txHash.slice(-8)}`,
        });
      }

      onSuccess?.(txHash);
    } catch (error: any) {
      if (error instanceof RequotePathPayment) {
        setQuoteStatus(error.message);
        setRefreshCount(count => count + 1);
        toast.warning(error.message, { id: PAY_TOAST_ID });
        return;
      }
      if ((error as { code?: string })?.code === 'DESTINATION_CANNOT_RECEIVE' && invoiceId && expiresAt) {
        setClaimableOffer(true);
        toast.warning('The seller cannot receive this asset directly yet. A claimable-balance payment is available.', {
          id: PAY_TOAST_ID,
        });
        return;
      }
      if (onError) {
        onError(error);
      } else {
        toast.error('Payment failed', {
          id: PAY_TOAST_ID,
          description: horizonStatus(error) || error.message || 'Try again',
        });
      }
    } finally {
      setLoading(false);
    }
  };

  const handlePayment = () => {
    void pay(true);
  };

  const handleFriendbotFunding = async () => {
    setFunding(true);
    setFundingError(null);
    try {
      const publicKey = await getUserPublicKey();
      if (!publicKey) {
        throw new Error('Could not get user public key');
      }

      await requestFriendbotFunding(publicKey);
      setOfferFunding(false);
      // Skip the balance check on the retry: Horizon may lag behind Friendbot.
      await pay(false);
    } catch (error) {
      console.error('Friendbot funding error:', error);
      setFundingError('Friendbot could not fund this account. Try again in a moment.');
    } finally {
      setFunding(false);
    }
  };

  const handleClaimablePayment = async () => {
    if (!invoiceId || !expiresAt) return;
    setClaimableLoading(true);
    try {
      const liveNetwork = await getWalletNetwork();
      if (liveNetwork === 'UNKNOWN' || getNetworkMismatch(liveNetwork, configuredNetwork)) {
        throw new Error('The selected wallet must confirm the configured Stellar network before paying');
      }
      const txHash = await sendClaimablePayment(
        destination,
        amount,
        memo,
        assetCode,
        issuer,
        expiresAt,
      );
      await invoiceApi.verifyClaimable(invoiceId, txHash);
      setSettled(true);
      setClaimableOffer(false);
      toast.success('Funds secured in a claimable balance', {
        id: PAY_TOAST_ID,
        description: 'The seller can claim the funds once their account is ready.',
      });
      onSuccess?.(txHash);
    } catch (error) {
      onError?.(error);
      toast.error('Could not create claimable balance', {
        id: PAY_TOAST_ID,
        description: error instanceof Error ? error.message : 'Try again.',
      });
    } finally {
      setClaimableLoading(false);
    }
  };

  return (
    <div>
      {networkMismatch && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 mb-4 text-sm text-red-800">
          Network mismatch: wallet is on {walletNetwork}, but the API is configured for {configuredNetwork}.
        </div>
      )}
      {networkUnconfirmed && (
        <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-3 mb-4 text-sm text-amber-900">
          The selected wallet has not confirmed its Stellar network. Payment actions stay disabled until it does.
        </div>
      )}
      {claimableOffer && (
        <div className="mb-4 rounded-lg border border-cyan-200 bg-cyan-50 p-4">
          <p className="text-sm text-cyan-900 mb-3">
            The seller cannot receive this asset yet. You can place the exact invoice amount in a claimable balance; the seller is the immediate claimant and you can reclaim it after the invoice expiry plus 30 days.
          </p>
          <button
            type="button"
            onClick={() => void handleClaimablePayment()}
            disabled={claimableLoading || loading || settled}
            className="btn btn-primary w-full"
          >
            {claimableLoading ? 'Building claimable payment…' : 'Pay into claimable balance'}
          </button>
        </div>
      )}
      {assetCode !== 'XLM' && issuer && !activeQuote && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4">
          <p className="text-sm text-amber-800 font-semibold mb-1">
            Paying with {assetCode}{isTestnetNetwork() ? ' (testnet)' : ''}
          </p>
          <p className="text-xs text-amber-700 break-all">
          Your {walletName} wallet needs a {assetCode} trustline to issuer {issuer} and at
            least {amount} {assetCode}. Without it the payment cannot go through.
          </p>
        </div>
      )}
      {(quotes.length > 0 || selectedAsset) && (
        <div className="mb-4 space-y-3 rounded-lg border border-gray-200 p-4">
          <label className="block text-sm font-medium">Pay with
            <select className="input mt-1 w-full" value={selectedAsset} disabled={loading}
              onChange={event => setSelectedAsset(event.target.value)}>
              <option value="">Invoice asset · {assetCode}</option>
              {!activeQuote && selectedAsset && <option value={selectedAsset}>Selected quote unavailable</option>}
              {quotes.map(quote => <option key={assetId(quote.source)} value={assetId(quote.source)}>
                {assetId(quote.source)}
              </option>)}
            </select>
          </label>
          {activeQuote && <>
            <p>Estimated spend <b>{activeQuote.sourceAmount} {activeQuote.source.getCode()}</b></p>
            <p>Rate {Number(activeQuote.sourceAmount) / Number(amount)} {activeQuote.source.getCode()} per {assetCode}</p>
            <p>Path {[activeQuote.source, ...activeQuote.path, activeQuote.destination].map(asset => asset.getCode()).join(' → ')}</p>
            <p>Seller receives exactly <b>{amount} {assetCode}</b>.</p>
            <label className="block text-sm">
              Max slippage in basis points (0–{MAX_SLIPPAGE_BPS})
              <input type="number" className="input mt-1" min={0} max={MAX_SLIPPAGE_BPS} step={1} value={slippageBps} disabled={loading}
                onChange={event => setSlippageBps(Math.min(MAX_SLIPPAGE_BPS, Math.max(0, Math.trunc(Number(event.target.value) || 0))))} />
            </label>
            <p>Maximum spend {pathSendMax(activeQuote.sourceAmount, slippageBps)} {activeQuote.source.getCode()}</p>
          </>}
          <button type="button" className="text-sm underline" onClick={() => setRefreshCount(count => count + 1)} disabled={loading}>
            Refresh quote
          </button>
          {quoteStatus && <p role="status" className="text-sm">{quoteStatus}</p>}
        </div>
      )}
      {timeBounds && !timeBounds.ok && (
        <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3 mb-4">
          {timeBounds.message}
        </p>
      )}
      {isTestnetNetwork() && offerFunding && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4" role="status">
          <p className="text-sm text-amber-800 mb-3">
            This account has no XLM to pay the network fee. Request test XLM from
            Friendbot, then the payment will retry.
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
                Requesting test XLM...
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
      <div className="mb-4 rounded-lg border border-gray-200 bg-gray-50 p-4">
        {feeSponsorshipEnabled && (
          <p className="mb-3 text-sm text-green-800">
            This invoice allows fee sponsorship. The payer still signs the payment; the service may pay its network fee.
          </p>
        )}
        <label className="flex items-start gap-3 text-sm font-medium text-gray-900">
          <input
            type="checkbox"
            checked={feeBumpEnabled}
            onChange={(event) => setFeeBumpEnabled(event.target.checked)}
            className="mt-1 h-4 w-4 rounded border-gray-300"
          />
          <span>
            Another account pays the network fee
            <span className="mt-1 block text-xs font-normal text-gray-600">
              Fee-bump this payment. The fee source account must also be available in
              your selected wallet.
            </span>
          </span>
        </label>

        {feeBumpEnabled && (
          <div className="mt-3">
            <label
              htmlFor="fee-source-account"
              className="mb-1 block text-xs font-medium text-gray-700"
            >
              Fee source account
            </label>
            <input
              id="fee-source-account"
              type="text"
              value={feeSource}
              onChange={(event) => setFeeSource(event.target.value)}
              placeholder="G..."
              className="input font-mono text-xs"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        )}
      </div>
      <button
        type="button"
        onClick={handlePayment}
        disabled={
          loading ||
          verifying ||
          settled ||
          disabled ||
          networkMismatch ||
          networkUnconfirmed ||
          (timeBounds !== undefined && !timeBounds.ok)
        }
        aria-busy={loading}
        className="btn btn-primary w-full flex items-center justify-center gap-2 text-lg py-4"
      >
        {loading ? (
          <>
            <Loader2 aria-hidden="true" className="w-5 h-5 animate-spin" />
            Processing...
          </>
        ) : (
          <>
            <Wallet aria-hidden="true" className="w-5 h-5" />
            Pay with {walletName}
          </>
        )}
      </button>
    </div>
  );
}
