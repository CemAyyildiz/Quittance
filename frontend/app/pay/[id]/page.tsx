'use client';

import { t } from '@/lib/i18n/format';

import { useEffect, useReducer, useRef, useState, type FormEvent } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { invoiceEventsUrl } from '@/lib/api';
import { useQueryClient } from '@/lib/queries/client';
import {
  applyInvoiceRealtimeEvent,
  useInvoice,
  usePaymentInfo,
  useVerifyInvoicePayment,
} from '@/lib/queries/invoice-queries';
import { isNotFoundError, type Invoice } from '@/lib/queries/types';
import { getPublicConfig } from '@/lib/config';
import PaymentButton from '@/components/PaymentButton';
import PaymentQrCodes from '@/components/PaymentQrCodes';
import PaymentMemo from '@/components/PaymentMemo';
import { buildStellarPaymentUri, buildStellarTxUri } from '@/lib/stellar-payment-uri';
import WalletConnect from '@/components/WalletConnect';
import UserProfile from '@/components/UserProfile';
import PaymentReceipt from '@/components/PaymentReceipt';
import PaymentStatus from '@/components/PaymentStatus';
import AssetLogo from '@/components/AssetLogo';
import CopyButton from '@/components/CopyButton';
import AmountDisplay from '@/components/AmountDisplay';
import StroopAmount from '@/components/StroopAmount';
import { formatAmount, formatDate, copyToClipboard } from '@/lib/utils';
import { shortenAddress } from '@/lib/shortenAddress';
import { useCountdown } from '@/lib/useCountdown';
import { Copy, ExternalLink, Loader2, Check, FileText, Mail, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { openInvoicePDF, proofDownloadErrorMessage, shareInvoiceByEmail } from '@/lib/export';
import { extractHorizonCode, mapHorizonError } from '@/lib/horizonErrorMap';
import { loadAssetIssuerDomain } from '@/lib/stellarToml';
import PayFlowStage from '@/components/PayFlowStage';
import { useI18n } from '@/lib/i18n/I18nProvider';
import Countdown from '@/components/Countdown';
import {
  initialPayFlow, isBusy, payFlowReducer,
  type PayFlowEvent,
} from '@/lib/payFlow';
import { useInvoiceEvents } from '@/lib/useInvoiceEvents';
import { clearPendingPayment, loadPendingPayment } from '@/lib/pendingPayment';
import { useWalletAddress, useWalletStore } from '@/lib/store';

const TX_HASH_PATTERN = /^[0-9a-fA-F]{64}$/;

const VERIFY_FIELD_BY_CODE: Record<string, string> = {
  MEMO_MISMATCH: 'memo',
  AMOUNT_MISMATCH: 'amount',
  DESTINATION_MISMATCH: 'destination',
  ASSET_MISMATCH: 'asset',
};

function describeVerifyFailure(error: any): string {
  const data = error?.response?.data;
  const field = typeof data?.code === 'string' ? VERIFY_FIELD_BY_CODE[data.code] : undefined;

  if (field) {
    return `Verification failed: the ${field} does not match this invoice.`;
  }

  if (data?.code === 'INVOICE_EXPIRED') {
    return 'This invoice has expired, so the payment cannot be verified.';
  }

  if (typeof data?.error === 'string' && data.error.trim()) {
    return data.error;
  }

  return 'Could not verify this transaction. Check the hash and try again.';
}

export default function PaymentPage() {
  const { t } = useI18n();
  const params = useParams();
  const id = params.id as string;

  const [copyFailedFor, setCopyFailedFor] = useState<string | null>(null);
  const [issuerDomain, setIssuerDomain] = useState<string | null>(null);
  const queryClient = useQueryClient();
  // Explicit pay-flow machine (#1271). A submitted hash persisted before a
  // reload restores as recoverable verification, never as payable.
  const [flow, dispatchFlow] = useReducer(payFlowReducer, initialPayFlow, (init) => {
    try {
      const pending = loadPendingPayment(id);
      if (pending) {
        return { ...init, context: { ...init.context, submittedTxHash: pending.txHash } };
      }
      const hash = window.sessionStorage.getItem(`payflow:${id}`);
      return hash && /^[0-9a-fA-F]{64}$/.test(hash)
        ? { ...init, context: { ...init.context, submittedTxHash: hash } }
        : init;
    } catch { return init; }
  });
  const flowRef = useRef(flow);
  const dispatch = (event: PayFlowEvent) => {
    flowRef.current = payFlowReducer(flowRef.current, event);
    dispatchFlow(event);
  };
  useEffect(() => {
    try {
      if (flow.context.submittedTxHash) {
        window.sessionStorage.setItem(`payflow:${id}`, flow.context.submittedTxHash);
      } else if (flow.state === 'settled' || flow.state === 'partially-paid') {
        clearPendingPayment(id);
      }
    } catch { /* sessionStorage unavailable: flow still works without resume */ }
  }, [flow.context.submittedTxHash, flow.state, id]);
  const verifiedRef = useRef(false);
  // The connected wallet comes from the single wallet store (#1264), not
  // local page state, so an extension account switch is seen here too.
  const userWallet = useWalletAddress();
  const invoiceStatusRef = useRef<string | null>(null);
  const [txHash, setTxHash] = useState('');
  const verifying = flow.state === 'verifying' && flow.context.manualVerification;
  const [verifyError, setVerifyError] = useState<string | null>(null);

  // Server data comes from the typed query cache (#1265), scoped by the
  // viewer address. A pending invoice is kept live by the server event
  // stream below, folding events into the cache (with its slow-poll
  // fallback); an unknown id's 404 is cached briefly but Retry refetches.
  const invoiceQuery = useInvoice(id, userWallet);
  const paymentInfoQuery = usePaymentInfo(id, userWallet);
  const verifyPayment = useVerifyInvoicePayment(userWallet);
  const verifyPaymentAsync = verifyPayment.mutateAsync;

  const invoice = invoiceQuery.data ?? null;
  const escrowSetupPending =
    invoice?.settlement === 'escrow' && !invoice?.escrowCreateTxHash;
  const paymentInfo = paymentInfoQuery.data ?? null;
  const loading = invoiceQuery.isLoading;
  const loadError: 'not_found' | 'network' | null =
    invoiceQuery.error && !invoice
      ? isNotFoundError(invoiceQuery.error)
        ? 'not_found'
        : 'network'
      : null;
  const paymentInfoLoading = paymentInfoQuery.isLoading;
  const paymentInfoError = paymentInfoQuery.isError
    ? 'Payment QR is unavailable right now.'
    : null;

  // Feed the pay-flow machine from the query cache instead of a manual
  // load: loading -> payable/partially-paid/settled, and a persisted
  // submitted hash resumes as recoverable verification.
  useEffect(() => {
    if (!invoice) return;
    dispatch({
      type: 'INVOICE_LOADED',
      status: invoice.status,
      partiallyPaid:
        invoice.status === 'PENDING' && Number(invoice.receivedAmount ?? 0) > 0,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoice?.id, invoice?.status, invoice?.receivedAmount]);

  useEffect(() => {
    if (loadError === 'not_found') {
      dispatch({ type: 'INVOICE_NOT_FOUND' });
    } else if (loadError === 'network') {
      dispatch({ type: 'LOAD_FAILED', recoverable: true, message: 'Failed to load invoice' });
      toast.error(t('ui.failed.to.load.invoice.eaf5d8'));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadError, invoiceQuery.error]);

  // A payment spotted by background revalidation (not by our own verify
  // or the stream) still gets its confirmation toast, exactly once.
  const previousStatusRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const status = invoice?.status;
    if (
      previousStatusRef.current === 'PENDING' &&
      status === 'PAID' &&
      !verifiedRef.current
    ) {
      toast.success(t('ui.payment.confirmed.729dc8'));
    }
    previousStatusRef.current = status;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoice?.status]);

  const previousWalletRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      previousWalletRef.current !== null &&
      previousWalletRef.current !== userWallet
    ) {
      setTxHash('');
      setVerifyError(null);
    }
    const previousWallet = previousWalletRef.current;
    previousWalletRef.current = userWallet;
    // The pay-flow machine tracks the store wallet (#1264/#1271): a switch
    // resets an unsubmitted attempt, never a submitted hash. Adopting the
    // wallet mid-payment (null -> address) must not reset a busy flow.
    if (previousWallet !== null || !isBusy(flowRef.current)) {
      dispatch({ type: 'WALLET_CHANGED', wallet: userWallet });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userWallet]);
  const timeRemaining = useCountdown(invoice?.status === 'PENDING' ? invoice.expiresAt : null);
  // A pending invoice whose countdown has reached zero is expired on this page
  // even if the server sweep has not flipped status yet. Paid invoices never
  // receive an expiry timestamp, so they do not show this state.
  const countdownExpired =
    invoice?.status === 'PENDING' &&
    Boolean(invoice.expiresAt) &&
    timeRemaining === 'Expired';
  useEffect(() => {
    if (timeRemaining === 'Expired') dispatch({ type: 'COUNTDOWN_EXPIRED' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeRemaining]);
  // Only payments that matched this invoice are recorded on it, and each one
  // is identified by its full 64-character Stellar transaction hash.
  const matchedPayments = invoice?.payments ?? [];
  const receivedAmount = invoice?.receivedAmount ?? '0';
  const remainingAmount = invoice?.remainingAmount ?? (typeof invoice?.amount === 'number'
    ? invoice.amount.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 7 })
    : invoice?.amount);
  // What the payer still owes while the invoice is open. A fully unpaid
  // invoice has received nothing, so this is the full amount; a remainder can
  // never be negative, even if the API ever reported inconsistent totals.
  const payableAmount =
    invoice?.status === 'PENDING' &&
    remainingAmount !== undefined &&
    Number(remainingAmount) < 0
      ? '0'
      : (remainingAmount ?? '0');

  useEffect(() => {
    const handleVisibilityChange = () => {
      const visible = document.visibilityState === 'visible';
      dispatch({ type: 'TAB_VISIBILITY_CHANGED', visible });
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () =>
      document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, []);

  useEffect(() => {
    invoiceStatusRef.current = invoice?.status ?? null;
  }, [invoice?.status]);

  // A pushed copy of this invoice. The server settles payments itself
  // (its Horizon monitor or a verify), so the page only listens, folds
  // the event into the query cache, and lets the pay-flow machine track
  // the outcome for its stage UI. The PENDING -> PAID toast is handled
  // by the status effect above, exactly once.
  const applyLiveInvoice = (next: Invoice | undefined) => {
    if (!next || next.id !== id) return;
    if (next.status === 'PAID') {
      dispatch({ type: 'INVOICE_SETTLED_EXTERNALLY' });
    } else if (next.status === 'ESCROWED') {
      if (next.settlement === 'escrow') toast.success('Escrow funded');
      dispatch({ type: 'VERIFY_SUCCEEDED', partiallyPaid: false });
    } else if (next.status === 'CANCELLED') {
      dispatch({ type: 'INVOICE_VOIDED' });
    } else if (next.status === 'EXPIRED') {
      dispatch({ type: 'COUNTDOWN_EXPIRED' });
    } else if (
      next.status === 'PENDING' &&
      Number(next.receivedAmount ?? 0) > 0
    ) {
      dispatch({ type: 'INVOICE_PARTIALLY_PAID_EXTERNALLY' });
    }
    invoiceStatusRef.current = next.status;
    applyInvoiceRealtimeEvent(queryClient, {
      type: 'invoice.updated',
      invoice: next,
    });
  };

  // Live updates while the invoice can still change for the payer. Falls
  // back to slow polling only when the event stream cannot be opened.
  const { status: liveStatus } = useInvoiceEvents({
    url: invoiceEventsUrl(id),
    enabled: invoice?.status === 'PENDING' && !countdownExpired,
    onSnapshot: (snapshot) => applyLiveInvoice(snapshot?.invoice),
    onEvent: (event) => applyLiveInvoice(event.invoice),
    poll: async () => {
      await invoiceQuery.refetch();
    },
  });

  useEffect(() => {
    if (timeRemaining === 'Expired' && invoice?.status === 'PENDING') {
      dispatchFlow({ type: 'COUNTDOWN_EXPIRED' });
    }
  }, [timeRemaining, invoice?.status]);

  useEffect(() => {
    if (!invoice || invoice.assetCode === 'XLM' || !invoice.assetIssuer) {
      setIssuerDomain(null);
      return;
    }

    let active = true;
    void loadAssetIssuerDomain(invoice.assetCode, invoice.assetIssuer)
      .then((domain) => {
        if (active) setIssuerDomain(domain);
      })
      .catch((error) => {
        console.warn('Could not load asset issuer domain:', error);
        if (active) setIssuerDomain(null);
      });

    return () => {
      active = false;
    };
  }, [invoice?.assetCode, invoice?.assetIssuer]);


  const handlePaymentSuccess = async (_txHash: string) => {
    // The machine already reached settled/partially-paid in PaymentButton;
    // revalidate the cached invoice/payment info now instead of the old
    // reload timer, and the event stream keeps checking while PENDING.
    clearPendingPayment(id);
    verifiedRef.current = true;
    // Payment event: refresh the payer balance (deduplicated in the store).
    void useWalletStore.getState().refreshBalances({ force: true });
    await Promise.all([invoiceQuery.refetch(), paymentInfoQuery.refetch()]);
  };

  const effectiveFlow = flow;

  const handlePaymentError = (error: unknown) => {
    const code = extractHorizonCode(error);
    const resolved = mapHorizonError(
      code ?? (error as { message?: unknown })?.message,
    );
    toast.error(t('ui.payment.failed.b1e8e7'), { description: resolved.message });
  };

  const handleVerifyHash = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const candidate = txHash.trim();
    setVerifyError(null);

    // Reject the obvious cases in the browser too; the API performs the same
    // check before it calls Horizon.
    if (!TX_HASH_PATTERN.test(candidate)) {
      setVerifyError('Enter a 64-character hexadecimal Stellar transaction hash.');
      return;
    }

    dispatch({ type: 'MANUAL_VERIFY_STARTED', txHash: candidate });
    try {
      // The mutation folds the settled invoice into the cache and
      // invalidates payment info/lists/stats; no manual reloads.
      const result = await verifyPaymentAsync({ id, txHash: candidate });
      verifiedRef.current = true;
      dispatch({
        type: 'VERIFY_SUCCEEDED',
        partiallyPaid: result?.status === 'PENDING' && Number(result?.receivedAmount ?? 0) > 0,
      });
      setTxHash('');
      toast.success(t('ui.payment.verified.911fd0'));
      void useWalletStore.getState().refreshBalances({ force: true });
    } catch (error: any) {
      const message = describeVerifyFailure(error);
      dispatch({ type: 'VERIFY_FAILED', message });
      setVerifyError(message);
    } finally {
    }
  };

  const retryVerification = async () => {
    const hash = effectiveFlow.context.submittedTxHash;
    if (!hash) return;
    dispatch({ type: 'RETRY_VERIFY' });
    try {
      const result = await verifyPaymentAsync({ id, txHash: hash });
      dispatch({
        type: 'VERIFY_SUCCEEDED',
        partiallyPaid: result?.status === 'PENDING' && Number(result?.receivedAmount ?? 0) > 0,
      });
      setVerifyError(null);
      toast.success(t('ui.payment.verified.911fd0'));
      void useWalletStore.getState().refreshBalances({ force: true });
    } catch (error: any) {
      const message = describeVerifyFailure(error);
      dispatch({ type: 'VERIFY_FAILED', message });
      setVerifyError(message);
    }
  };

  const copyInfo = async (text: string, label: string) => {
    const success = await copyToClipboard(text);
    if (success) {
      toast.success(t('common.copied', { label }));
    }
  };

  const handleDownloadPDF = async () => {
    if (!invoice) return;
    try {
      // The seller downloads directly; a payer through a signed link.
      await openInvoicePDF(invoice as any, { sellerPublicKey: userWallet });
      toast.success(t('ui.payment.proof.downloaded'));
    } catch (error) {
      toast.error(proofDownloadErrorMessage(error));
    }
  };

  const handleEmailShare = () => {
    if (!invoice) return;
    if (!invoice.customerEmail) {
      toast.error(t('ui.no.client.email.on.this.invoice.e50b41'));
      return;
    }
    shareInvoiceByEmail(invoice as any);
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-logo-pattern relative flex items-center justify-center">
        <div className="orb orb-1"></div>
        <div className="orb orb-2"></div>
        <div className="orb orb-3"></div>
        <div className="relative" role="status">
          <div className="absolute inset-0 bg-gradient-to-r from-cyan-400 to-blue-500 rounded-full blur-2xl opacity-30" aria-hidden="true"></div>
          <Loader2
            className="w-16 h-16 animate-spin text-cyan-400 relative z-10"
            aria-label={t('ui.loading.payment.details.6584f4')}
          />
          <span className="sr-only">{t('ui.loading.payment.details.6584f4')}</span>
        </div>
      </div>
    );
  }

  if (loadError === 'network') {
    return (
      <div className="min-h-screen bg-logo-pattern relative flex items-center justify-center">
        <div className="orb orb-1"></div>
        <div className="orb orb-2"></div>
        <div className="orb orb-3"></div>
        <div className="card text-center max-w-md relative z-10" role="alert">
          <h2 className="text-2xl font-bold text-red-600 mb-2">{t('ui.could.not.load.invoice.612cd4')}</h2>
          <p className="text-gray-700">{t('ui.a.network.error.stopped.this.payment.page.from.l.c9f35b')}</p>
          <button
            type="button"
            onClick={() => {
              void invoiceQuery.refetch();
              void paymentInfoQuery.refetch();
            }}
            className="btn btn-primary mt-4"
          >
            {t('common.retry')}
          </button>
        </div>
      </div>
    );
  }

  if (!invoice || loadError === 'not_found') {
    return (
      <div className="min-h-screen bg-logo-pattern relative flex items-center justify-center">
        <div className="orb orb-1"></div>
        <div className="orb orb-2"></div>
        <div className="orb orb-3"></div>
        <div className="card text-center max-w-md relative z-10">
          <h2 className="text-2xl font-bold text-red-600 mb-2">{t('pay.invoiceNotFound')}</h2>
          <p className="text-gray-700">{t('ui.the.invoice.you.re.looking.for.doesn.t.exist.8f7e08')}</p>
        </div>
      </div>
    );
  }

  // The SEP-7 URI is the wallet handoff for this invoice: build it once from the
  // invoice (issuer only matters for credit assets) and prefer the API's value.
  const stellarPaymentUri =
    paymentInfo?.stellarPaymentUri ??
    buildStellarPaymentUri(
      invoice.sellerMuxedAddress ?? invoice.sellerPublicKey,
      payableAmount,
      invoice.assetCode,
      invoice.memo,
      invoice.assetIssuer
    );
  const stellarTxUri =
    paymentInfo?.stellarTxUri ??
    buildStellarTxUri({
      invoiceId: invoice.id,
      destination: invoice.sellerMuxedAddress ?? invoice.sellerPublicKey,
      amount: payableAmount,
      assetCode: invoice.assetCode,
      assetIssuer: invoice.assetIssuer,
      memo: invoice.memo,
      expiresAt: invoice.expiresAt,
    });
  const sellerWalletConnected = userWallet === invoice.sellerPublicKey;

  const horizonUrl =
    getPublicConfig().network === 'TESTNET'
      ? 'https://stellar.expert/explorer/testnet'
      : 'https://stellar.expert/explorer/public';

  return (
    <div className="min-h-screen bg-logo-pattern relative py-8 sm:py-12 px-4">
      <div className="orb orb-1"></div>
      <div className="orb orb-2"></div>
      <div className="orb orb-3"></div>
      <div className="max-w-4xl mx-auto relative z-10">
        <header className="fixed top-0 start-0 end-0 z-50 premium-header border-b border-gray-200">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between">
            <Link href="/" className="flex items-center gap-3">
              <span className="font-display text-2xl tracking-tight text-[var(--ink)]">
                {t('ui.quittance.4488b8')}
              </span>
            </Link>
            <div className="flex items-center gap-3">
              {!userWallet ? (
                <WalletConnect />
              ) : (
                <UserProfile userWallet={userWallet} />
              )}
            </div>
          </div>
        </header>

        <div className="pt-20">
        <div className="text-center mb-10 sm:mb-12">
          <div className="inline-block mb-4 px-6 py-2 bg-gradient-to-r from-cyan-400/20 to-blue-500/20 backdrop-blur-md rounded-full border border-white/30">
            <span className="text-[var(--ink)] text-sm font-semibold tracking-wide">{t('pay.securePayment')}</span>
          </div>
          <h1 className="text-3xl sm:text-5xl font-bold text-[var(--ink)] mb-2 sm:mb-3">{t('pay.title')}</h1>
          <p className="text-xl text-gray-700">{t('pay.subtitle')}</p>
        </div>

        <PayFlowStage flow={effectiveFlow} explorerBaseUrl={horizonUrl} onRetryVerify={retryVerification} />
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 sm:gap-8">
          <div className="card">
            <h2 className="text-3xl font-bold text-gray-900 mb-8">{t('ui.payment.details.b8579d')}</h2>

            <div className="space-y-5 mb-8">
              <div className="bg-gradient-to-br from-cyan-50 to-blue-50 border-2 border-cyan-200/50 rounded-2xl p-8 text-center shadow-lg">
                <p className="text-sm text-gray-600 mb-4 font-semibold uppercase tracking-wide">{t('ui.amount.to.pay.e26102')}</p>
                <div className="flex items-center justify-center gap-4">
                  <div className="relative">
                    <div className="absolute inset-0 bg-gradient-to-r from-cyan-400 to-blue-500 rounded-full blur-lg opacity-40"></div>
                    <AssetLogo code={invoice.assetCode} size={50} showName={false} priority={true} />
                  </div>
                  <div>
                    <AmountDisplay
                      amount={payableAmount}
                      assetCode={invoice.assetCode}
                      decimals={7}
                      size="xl"
                      showAssetKind
                    />
                    <StroopAmount
                      amount={payableAmount}
                      className="block text-sm font-medium text-gray-600 mt-1 break-all"
                    />
                    {Number(receivedAmount) > 0 && (
                      <p className="mt-2 text-sm text-gray-600">
                        {invoice.amount} {invoice.assetCode} total · {receivedAmount} {invoice.assetCode} already paid
                      </p>
                    )}
                    {issuerDomain && (
                      <p className="mt-2 text-sm font-medium text-gray-600">
                        {issuerDomain}
                      </p>
                    )}
                  </div>
                </div>
              </div>

              {invoice.description && (
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                  <p className="text-sm text-gray-600 mb-1">{t('ui.payment.for.c8dd5a')}</p>
                  <p className="text-gray-800 font-medium">{invoice.description}</p>
                </div>
              )}

              <div className="bg-gray-50 border border-gray-200 rounded-lg p-4">
                <p className="text-sm text-gray-600 mb-1">{t('ui.invoice.number.775468')}</p>
                <p className="font-mono text-sm text-gray-900 break-all">
                  {invoice.invoiceNumber?.trim() || invoice.id}
                </p>
              </div>

              <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                <p className="text-sm text-blue-600 font-semibold">{t('ui.pay.to.b6e3da')}</p>
                {invoice.sellerName && <p className="text-lg font-bold text-blue-800">{invoice.sellerName}</p>}
                <div className="flex items-center justify-between gap-2 mt-0.5">
                  <p
                    data-testid="seller-address-short"
                    className="font-mono text-sm text-blue-800"
                    title={invoice.sellerPublicKey}
                  >
                    {shortenAddress(invoice.sellerPublicKey, { prefixLength: 8, suffixLength: 8 })}
                  </p>
                  <CopyButton
                    text={invoice.sellerPublicKey}
                    label="Copy"
                    ariaLabel="Copy seller address"
                    onCopy={(success) => setCopyFailedFor(success ? null : invoice.sellerPublicKey)}
                    data-testid="copy-seller-address"
                    className="text-xs px-2 py-1"
                  />
                </div>
                {copyFailedFor && copyFailedFor === invoice.sellerPublicKey && (
                  <p role="alert" className="mt-2 text-sm text-blue-900">
                    Copy failed. Select the full seller address manually:
                    <span className="block select-all break-all font-mono">{invoice.sellerPublicKey}</span>
                  </p>
                )}
              </div>

              <div className="border-b pb-4">
                <p className="text-sm text-gray-600 mb-1">{t('ui.status.bae7d5')}</p>
                <div className="inline-flex items-center gap-2 mt-1">
                  {invoice.status === 'PENDING' && (
                    <>
                      <div className="w-2 h-2 bg-yellow-500 rounded-full animate-pulse"></div>
                      <span className="text-yellow-700 font-semibold">{t('ui.waiting.for.payment.970b01')}</span>
                    </>
                  )}
                  {invoice.status === 'PAID' && (
                    <>
                      <div className="w-2 h-2 bg-green-500 rounded-full"></div>
                      <span className="text-green-700 font-semibold">{t('ui.paid.dc9d45')}</span>
                    </>
                  )}
                  {invoice.status === 'REFUNDED' && (
                    <>
                      <div className="w-2 h-2 bg-blue-500 rounded-full"></div>
                      <span className="text-blue-700 font-semibold">{t('ui.refunded.d6fbc7')}</span>
                    </>
                  )}
                  {invoice.status === 'EXPIRED' && (
                    <>
                      <div className="w-2 h-2 bg-red-500 rounded-full"></div>
                      <span className="text-red-700 font-semibold">{t('ui.expired.a689a9')}</span>
                    </>
                  )}
                  {invoice.status === 'CLAIMABLE' && (
                    <>
                      <div className="w-2 h-2 bg-sky-500 rounded-full"></div>
                      <span className="text-sky-700 font-semibold">{t('claimable.waiting')}</span>
                    </>
                  )}
                  {invoice.status === 'CANCELLED' && (
                    <>
                      <div className="w-2 h-2 bg-gray-500 rounded-full"></div>
                      <span className="text-gray-700 font-semibold">{t('ui.voided.45aa9f')}</span>
                    </>
                  )}
                </div>
              </div>

              {invoice.status === 'CLAIMABLE' && (
                <div className="bg-sky-50 border border-sky-200 rounded-lg p-4" role="status">
                  <p className="text-sm font-semibold text-sky-900 mb-1">{t('claimable.waiting')}</p>
                  <p className="text-sm text-sky-800">
                    The payer funded a claimable balance. The seller claims it from their dashboard;
                    if they do not, the payer can reclaim it 30 days after the invoice expires.
                  </p>
                </div>
              )}

              {invoice.status === 'PENDING' &&
                userWallet &&
                userWallet === invoice.sellerPublicKey && (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-4" role="alert">
                  <p className="text-sm font-semibold text-amber-900 mb-1">
                    {t('ui.seller.wallet.connected.a70ab5')}
                  </p>
                  <p className="text-sm text-amber-800">
                    {t('ui.the.seller.cannot.settle.their.own.invoice.share.a11d50')}
                  </p>
                </div>
              )}

              {invoice.status === 'PENDING' && !countdownExpired && (
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                  <p className="text-sm text-blue-800 font-semibold mb-1">{t('ui.expires.in.d94012')}</p>
                  <Countdown expiresAt={invoice.expiresAt} className="text-blue-700 font-semibold text-lg" />
                </div>
              )}
              {countdownExpired && (
                <div className="bg-red-50 border border-red-200 rounded-lg p-4" role="status">
                  <p className="text-sm text-red-800 font-semibold mb-1">{t('pay.invoiceExpired')}</p>
                  <p className="text-red-700">{t('pay.invoiceExpiredDetail')}</p>
                </div>
              )}
              {invoice.status === 'PENDING' && liveStatus === 'fallback' && (
                <p className="text-sm text-amber-700" role="status">
                  {t('ui.live.payment.connection.dropped.checking.for.pay.93813e')}
                </p>
              )}

              {invoice.status === 'PENDING' && escrowSetupPending && !countdownExpired && (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-4" role="status">
                  <p className="text-sm text-amber-900 font-semibold mb-1">{t('ui.escrow.setup.pendingTitle')}</p>
                  <p className="text-sm text-amber-800">
                    {t('ui.escrow.setup.pendingDetail')}
                  </p>
                </div>
              )}
              {invoice.status === 'ESCROWED' && (
                <div className="bg-cyan-50 border border-cyan-200 rounded-lg p-4" role="status">
                  <p className="text-sm text-cyan-900 font-semibold mb-1">{t('ui.escrow.status.heldTitle')}</p>
                  <p className="text-sm text-cyan-800">
                    {t('ui.escrow.status.heldDetail')}
                  </p>
                  {invoice.fundingTxHash && (
                    <code className="mt-2 block break-all text-xs font-mono text-cyan-900">{invoice.fundingTxHash}</code>
                  )}
                </div>
              )}
              {invoice.status === 'PAID' && (
                <div className="bg-green-50 border border-green-200 rounded-lg p-4">
                  <p className="text-sm text-green-800 font-semibold mb-1">{t('ui.payment.completed.4abf18')}</p>
                  <p className="text-green-700 font-semibold">
                    {invoice.paidAt ? formatDate(invoice.paidAt) : ''}
                  </p>
                </div>
              )}
              {invoice.status === 'REFUNDED' && (
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                  <p className="text-sm text-blue-800 font-semibold mb-1">{t('ui.payment.refunded.71ed1e')}</p>
                  <p className="text-blue-700">The seller returned the full payment on Stellar{invoice.refundedAt ? ` on ${formatDate(invoice.refundedAt)}` : ''}.</p>
                </div>
              )}

              {invoice.status === 'PAID' && invoice.receiptDigest?.hex && (
                <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-3">
                  <div>
                    <p className="text-sm text-slate-600 font-semibold mb-1">
                      {t('ui.proof.digest.ab6203')} ({invoice.receiptDigest.scheme})
                    </p>
                    <code className="block text-xs font-mono text-slate-900 break-all bg-white border rounded p-2">
                      {invoice.receiptDigest?.hex}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyInfo(invoice.receiptDigest?.hex ?? '', 'Receipt digest')}
                      className="mt-2 text-xs text-cyan-700 hover:underline"
                    >
                      {t('ui.copy.digest.8ed2d0')}
                    </button>
                  </div>
                </div>
              )}
            </div>

            {invoice.status === 'PAID' && sellerWalletConnected && (
              <div className="border-t pt-5 flex gap-2">
                <button
                  onClick={handleDownloadPDF}
                  className="btn btn-primary flex-1 flex items-center justify-center gap-2"
                  aria-label={t('ui.download.proof.869ab2')}
                >
                  <FileText className="w-4 h-4" aria-hidden="true" />
                  {t('ui.download.proof.869ab2')}
                </button>
                {invoice.customerEmail && (
                  <button
                    onClick={handleEmailShare}
                    className="btn btn-outline flex items-center justify-center gap-2 px-4"
                    title={t('ui.email.proof.adb7f0')}
                    aria-label={t('ui.email.payment.proof.f355ee')}
                  >
                    <Mail className="w-4 h-4" aria-hidden="true" />
                  </button>
                )}
              </div>
            )}

            {invoice.status === 'ESCROWED' && (
              <PaymentStatus status="ESCROWED" txHash={invoice.fundingTxHash} />
            )}

            {invoice.status === 'REFUNDED' && (
              <PaymentStatus status="REFUNDED" txHash={invoice.refundTxHash} />
            )}

            {invoice.status === 'PENDING' && !countdownExpired && (
              <div className="bg-gray-50 p-4 rounded-lg space-y-3 border">
                <h3 className="font-semibold text-gray-900 mb-1">{t('ui.pay.manually.from.any.wallet.ea954f')}</h3>
                <p className="text-xs text-gray-600 mb-4">
                  {t('ui.send.the.exact.amount.to.the.destination.below.a.017d7f')}
                </p>

                <div>
                  <p className="text-xs text-gray-600 mb-1">{t('ui.destination.d42713')}</p>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 text-xs bg-white p-2 rounded border truncate">
                      {invoice.sellerMuxedAddress ?? invoice.sellerPublicKey}
                    </code>
                    <button
                      onClick={() => copyInfo(invoice.sellerMuxedAddress ?? invoice.sellerPublicKey, 'Address')}
                      className="p-2 hover:bg-gray-200 rounded transition"
                      aria-label={t('ui.copy.destination.82145b')}
                    >
                      <Copy className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <PaymentMemo memo={invoice.memo} />

                <div>
                  <p className="text-xs text-gray-600 mb-1">{t('ui.amount.43dc85')}</p>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 text-xs bg-white p-2 rounded border font-semibold">
                      {payableAmount}
                      <StroopAmount amount={payableAmount} className="ms-2 font-normal text-gray-500" />
                    </code>
                    <CopyButton
                      text={String(payableAmount)}
                      ariaLabel={t('ui.copy.amount.1e3e6a')}
                      iconOnly
                      className="p-2 hover:bg-gray-200 rounded transition"
                      onCopy={(ok) => {
                        if (!ok) toast.error(t('pay.couldNotCopyAmount'));
                      }}
                    />
                  </div>
                </div>

                <div>
                  <p className="text-xs text-gray-600 mb-1">{t('ui.asset.code.1a5357')}</p>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 text-xs bg-white p-2 rounded border font-semibold">
                      {invoice.assetCode}
                    </code>
                    <button
                      onClick={() => copyInfo(invoice.assetCode, 'Asset code')}
                      className="p-2 hover:bg-gray-200 rounded transition"
                      aria-label={t('ui.copy.asset.code.708c4d')}
                    >
                      <Copy className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {invoice.assetCode !== 'XLM' && invoice.assetIssuer && (
                  <div>
                    <p className="text-xs text-gray-600 mb-1">{t('ui.asset.issuer.7fd23c')}</p>
                    <div className="flex items-center gap-2">
                      <code
                        className="flex-1 text-xs bg-white p-2 rounded border truncate"
                        title={invoice.assetIssuer}
                      >
                        {invoice.assetIssuer}
                      </code>
                      <button
                        onClick={() => copyInfo(invoice.assetIssuer!, 'Asset issuer')}
                        className="p-2 hover:bg-gray-200 rounded transition"
                        aria-label={t('ui.copy.asset.issuer.642c6f')}
                      >
                        <Copy className="w-4 h-4" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                )}

                <form onSubmit={handleVerifyHash} className="mt-5 pt-4 border-t border-gray-200 space-y-3">
                  <div>
                    <label htmlFor="transaction-hash" className="label">
                      {t('ui.transaction.hash.7f77cc')}
                    </label>
                    <input
                      id="transaction-hash"
                      type="text"
                      value={txHash}
                      onChange={(event) => {
                        setTxHash(event.target.value);
                        if (verifyError) setVerifyError(null);
                      }}
                      placeholder={t('ui.paste.the.64.character.transaction.hash.c3483f')}
                      className="input font-mono text-xs"
                      autoComplete="off"
                      spellCheck={false}
                      aria-invalid={verifyError ? true : undefined}
                      aria-describedby={verifyError ? 'transaction-hash-error' : undefined}
                    />
                  </div>

                  {verifyError && (
                    <p
                      id="transaction-hash-error"
                      role="alert"
                      className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2"
                    >
                      {verifyError}
                    </p>
                  )}

                  <button type="submit" disabled={verifying || isBusy(effectiveFlow)} className="btn btn-primary w-full">
                    {verifying && (
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    )}
                    {verifying ? 'Verifying…' : 'Verify payment'}
                  </button>
                </form>
              </div>
            )}
          </div>

          <div className="space-y-6">
            {invoice.status === 'PAID' && (
              <PaymentReceipt
                invoice={invoice}
                userWallet={userWallet}
                showPrivateContacts={sellerWalletConnected}
                showProofActions={sellerWalletConnected}
              />
            )}

            {(invoice.status === 'EXPIRED' || countdownExpired) && (
              <div className="card text-center py-8" role="status">
                <div className="inline-flex items-center justify-center w-20 h-20 bg-red-100 rounded-full mb-4">
                  <svg className="w-12 h-12 text-red-600" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </div>
                <h3 className="text-2xl font-bold text-red-700 mb-2">{t('ui.payment.expired.569134')}</h3>
                <p className="text-gray-600">{t('ui.this.invoice.has.expired.843e19')}</p>
              </div>
            )}

            {invoice.status === 'CANCELLED' && (
              <div className="card text-center py-8" role="status" data-testid="voided-invoice-notice">
                <h3 className="text-2xl font-bold text-gray-800 mb-2">
                  {t('ui.invoice.voided.885599')}
                </h3>
                <p className="text-gray-600">
                  {t('ui.the.seller.voided.this.invoice.so.it.cannot.be.p.25280f')}
                </p>
              </div>
            )}

            {invoice.status === 'PENDING' && !invoice.paymentTxHash && (
              <>
                {!countdownExpired && Number(receivedAmount) > 0 && (
                  <div className="card" aria-live="polite">
                    <h3 className="text-lg font-semibold mb-3">{t('ui.partial.payment.progress.98c139')}</h3>
                    <dl className="grid grid-cols-2 gap-3 text-sm">
                      <div>
                        <dt className="text-gray-500">{t('ui.received.27548c')}</dt>
                        <dd className="font-semibold">{formatAmount(receivedAmount)} {invoice.assetCode}</dd>
                      </div>
                      <div>
                        <dt className="text-gray-500">{t('ui.remaining.cc632b')}</dt>
                        <dd className="font-semibold">{formatAmount(remainingAmount ?? '0')} {invoice.assetCode}</dd>
                      </div>
                    </dl>
                  </div>
                )}
                {!countdownExpired && (
                <>
                <div className="card">
                  <h3 className="text-lg font-semibold mb-3">{t('ui.matched.payments.112605')}</h3>
                  {matchedPayments.length > 0 ? (
                    <>
                      <p className="text-sm text-gray-600 mb-3">
                        {t('ui.these.transactions.already.count.towards.this.in.56e86b')}
                      </p>
                      <ul
                        className="space-y-2"
                        aria-label={t('ui.matched.payment.transaction.hashes.8a894f')}
                      >
                        {matchedPayments.map((payment) => (
                          <li key={payment.txHash}>
                            <code className="block text-xs font-mono bg-gray-50 border border-gray-200 rounded p-2 break-all">
                              {payment.txHash}
                            </code>
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : (
                    <p className="text-sm text-gray-600">
                      {t('ui.no.payments.have.matched.this.invoice.yet.503d2a')}
                    </p>
                  )}
                </div>
                <div className="card">
                  <h3 className="text-lg font-semibold text-center mb-4">{t('ui.scan.qr.code.04e3f1')}</h3>
                  {paymentInfoLoading ? (
                    <div className="min-h-48 flex flex-col items-center justify-center gap-3 text-gray-600" role="status">
                      <Loader2
                        className="w-8 h-8 animate-spin text-cyan-500"
                        aria-label={t('ui.loading.payment.qr.8e4768')}
                      />
                      <p className="text-sm">{t('ui.loading.payment.qr.bbf5a1')}</p>
                    </div>
                  ) : paymentInfoError || !paymentInfo ? (
                    <div className="min-h-48 flex flex-col items-center justify-center gap-4 rounded-lg border border-amber-200 bg-amber-50 p-5 text-center">
                      <p className="text-sm text-amber-800">
                        {paymentInfoError || 'Payment QR is not available for this invoice.'}
                      </p>
                      <button
                        type="button"
                        onClick={() => void paymentInfoQuery.refetch()}
                        className="btn btn-outline inline-flex items-center gap-2"
                      >
                        <RefreshCw className="w-4 h-4" aria-hidden="true" />
                        {t('ui.retry.qr.6791ab')}
                      </button>
                    </div>
                  ) : (
                    <PaymentQrCodes
                      paymentUrl={paymentInfo.paymentUrl}
                      stellarPaymentUri={stellarPaymentUri}
                      stellarTxUri={stellarTxUri}
                      size={220}
                    />
                  )}
                </div>

                <div className="card">
                  <h3 className="text-lg font-semibold text-center mb-2">
                    {t('ui.sep.7.payment.uri.a6eea1')}
                  </h3>
                  <p className="text-sm text-gray-600 text-center mb-4">
                    {t('ui.open.this.invoice.in.a.wallet.that.supports.sep.27ed69')}
                  </p>
                  <p className="text-xs text-gray-600 text-center mb-4">
                    Pay before {formatDate(invoice.expiresAt)}. When paying manually, set the
                    transaction max time to that deadline; later or unbounded payments are
                    rejected.
                  </p>
                  <code className="block text-xs font-mono text-gray-700 break-all bg-gray-50 border border-gray-200 rounded-lg p-3 mb-4">
                    {stellarPaymentUri}
                  </code>
                  <a
                    href={stellarPaymentUri}
                    className="btn btn-primary w-full inline-flex items-center justify-center gap-2"
                  >
                    <ExternalLink className="w-4 h-4" aria-hidden="true" />
                    {t('ui.open.in.stellar.wallet.9a1924')}
                  </a>
                  {paymentInfo?.paymentUrl && (
                    <p className="text-xs text-gray-500 text-center mt-4">
                      No wallet handler?{' '}
                      <a
                        href={paymentInfo.paymentUrl}
                        className="text-cyan-700 underline font-medium"
                      >
                        {t('ui.use.the.web.payment.link.8b1f34')}
                      </a>
                    </p>
                  )}
                </div>
                </>
                )}

                <div className="card">
                  <h3 className="text-xl font-semibold text-center mb-4">{t('ui.pay.with.wallet.389531')}</h3>

                  <div className="hidden sm:block bg-blue-50 border border-blue-200 rounded-lg p-4 mb-6">
                    <p className="text-sm text-blue-800 font-semibold mb-2">{t('ui.how.to.pay.67e22c')}</p>
                    <ol className="text-sm text-blue-700 space-y-1.5 list-decimal list-inside">
                      <li>{t('ui.connect.your.freighter.wallet.8d865a')}</li>
                      <li>{t('ui.click.pay.with.freighter.998cc1')}</li>
                      <li>{t('ui.confirm.the.transaction.08f238')}</li>
                    </ol>
                  </div>

                  <div className="flex justify-center mb-4">
                    <WalletConnect />
                  </div>

                  {escrowSetupPending ? (
                    <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
                      {t('ui.escrow.setup.notConfirmed')}
                    </p>
                  ) : (
                    <PaymentButton
                      destination={invoice.sellerMuxedAddress ?? invoice.sellerPublicKey}
                      amount={payableAmount}
                      memo={invoice.memo}
                      assetCode={invoice.assetCode}
                      assetIssuer={invoice.assetIssuer}
                      invoiceId={invoice.id}
                      sponsorshipEnabled={invoice.sponsorshipEnabled === true}
                      feeSponsorshipEnabled={invoice.feeSponsorshipEnabled === true}
                      escrow={invoice.settlement === 'escrow' ? invoice : undefined}
                      walletAddress={userWallet}
                      expiresAt={invoice.expiresAt}
                      disabled={verifying || countdownExpired || effectiveFlow.context.manualVerification || escrowSetupPending}
                      flow={flow}
                      dispatchFlow={dispatch}
                      explorerBaseUrl={horizonUrl}
                      onSuccess={handlePaymentSuccess}
                      onError={handlePaymentError}
                    />
                  )}

                  <div className="mt-6 pt-4 border-t text-center">
                    <p className="text-xs text-gray-500">{t('ui.secure.payment.on.stellar.blockchain.79f9ea')}</p>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        </div>
      </div>
    </div>
  );
}

