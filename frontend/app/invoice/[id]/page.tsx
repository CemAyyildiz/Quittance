'use client';

import { t } from '@/lib/i18n/format';

import { useEffect, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { invoiceApi, invoiceEventsUrl } from '@/lib/api';
import { sendPayment, sendRefundClaimableBalance } from '@/lib/stellar';
import { amountToStroops } from '@/lib/formatStroops';
import {
  useAnchorInvoice,
  useDuplicateInvoice,
  useInvoice,
  useMarkUncollectible,
  usePaymentInfo,
  useRefundInvoice,
  useUpdateInvoiceDescription,
  useVoidInvoice,
} from '@/lib/queries/invoice-queries';
import PaymentQrCodes from '@/components/PaymentQrCodes';
import { buildStellarPaymentUri, buildStellarTxUri } from '@/lib/stellar-payment-uri';
import PaymentStatus from '@/components/PaymentStatus';
import WalletConnect from '@/components/WalletConnect';
import UserProfile from '@/components/UserProfile';
import PaymentReceipt from '@/components/PaymentReceipt';
import AssetLogo from '@/components/AssetLogo';
import { formatAmount, formatDate, copyToClipboard } from '@/lib/utils';
import { formatStroops } from '@/lib/formatStroops';
import { formatUtc } from '@/lib/formatUtc';
import { createPayerProofLink, openInvoicePDF, proofDownloadErrorMessage } from '@/lib/export';
import { submitAnchorTransaction } from '@/lib/anchor';
import ConfirmDialog from '@/components/ConfirmDialog';
import Countdown from '@/components/Countdown';
import SellerSignIn from '@/components/SellerSignIn';
import UnmatchedPaymentsPanel from '@/components/UnmatchedPaymentsPanel';
import { useSellerSession } from '@/lib/seller-session';
import { useWalletAddress } from '@/lib/store';
import { useInvoiceEvents } from '@/lib/useInvoiceEvents';
import { ArrowLeft, Share2, Loader2, Download, Copy, Ban, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { assembleAndSignEscrow } from '@/lib/escrow';

function formatInvoiceAmount(value: unknown): string {
  const stroops = amountToStroops(value as string | number | undefined);
  return stroops ? formatStroops(stroops) : formatAmount((value as number | string) ?? 0, 7);
}

function formatLineTotal(quantity: unknown, unitPrice: unknown): string {
  const q = amountToStroops(String(quantity));
  const p = amountToStroops(unitPrice as string | number | undefined);
  if (!q || !p) return '0.0000000';
  const total = (BigInt(q) * BigInt(p) + 5_000_000n) / 10_000_000n;
  return formatStroops(total);
}

function formatRefundAmount(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const fraction = (stroops % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export default function InvoiceDetailPage() {
  const params = useParams();
  const router = useRouter();
  const id = params.id as string;

  const [uncollectibleOpen, setUncollectibleOpen] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState('');
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const [voidOpen, setVoidOpen] = useState(false);
  const [refundError, setRefundError] = useState<string | null>(null);
  const [copyCustomerEmail, setCopyCustomerEmail] = useState(false);
  const [anchoring, setAnchoring] = useState(false);
  const [unrecordedAnchorTxHash, setUnrecordedAnchorTxHash] = useState<string | null>(null);
  // The connected wallet comes from the single wallet store (#1264), not
  // local page state, so an extension account switch is seen here too.
  const userWallet = useWalletAddress();
  const [refundTxHash, setRefundTxHash] = useState('');
  const [refundSending, setRefundSending] = useState(false);
  const [refundPaymentTxHash, setRefundPaymentTxHash] = useState('');
  const [refundAmount, setRefundAmount] = useState('');
  const [refundClaimableOffer, setRefundClaimableOffer] = useState(false);
  const [escrowActing, setEscrowActing] = useState(false);

  // Server data comes from the typed query cache (#1265), keyed by the
  // viewer address: private contact fields fetched as the owning seller
  // live under that seller's scope and are cleared on account change,
  // so they cannot be shown after switching to a non-owner wallet.
  const invoiceQuery = useInvoice(id, userWallet, { sellerPublicKey: userWallet });
  const paymentInfoQuery = usePaymentInfo(id, userWallet);
  const invoice = invoiceQuery.data ?? null;
  const paymentInfo = paymentInfoQuery.data ?? null;
  const loading = invoiceQuery.isLoading;

  const voidInvoice = useVoidInvoice();
  const markUncollectible = useMarkUncollectible();
  const duplicateInvoice = useDuplicateInvoice();
  const refundInvoice = useRefundInvoice();
  const updateDescription = useUpdateInvoiceDescription();
  const anchorInvoice = useAnchorInvoice();
  const voiding = voidInvoice.isPending;
  const uncollecting = markUncollectible.isPending;
  const duplicating = duplicateInvoice.isPending;
  const refunding = refundInvoice.isPending || refundSending;
  const savingDescription = updateDescription.isPending;

  // Seller actions call seller routes, which need the wallet's session.
  const { session, signedIn, signingIn, signInFailed, signIn } = useSellerSession(userWallet);
  const isOwnerWallet =
    Boolean(userWallet) &&
    Boolean(invoice) &&
    userWallet!.toLowerCase() === String(invoice?.sellerPublicKey ?? '').toLowerCase();
  const isSeller = isOwnerWallet && signedIn;
  const sessionToken = session?.token;
  const refundPayments = invoice
    ? (invoice.payments?.length
      ? invoice.payments
      : invoice.paymentTxHash && invoice.payerPublicKey
        ? [{ txHash: invoice.paymentTxHash, payerPublicKey: invoice.payerPublicKey, amount: String(invoice.amount) }]
        : [])
    : [];
  const selectedRefundPayment = refundPayments.find(
    (payment: any) => payment.txHash === refundPaymentTxHash,
  ) ?? refundPayments[0];
  const selectedRefundedAmount = (invoice?.refunds ?? [])
    .filter((refund: any) => refund.paymentTxHash === selectedRefundPayment?.txHash)
    .reduce((sum: bigint, refund: any) => sum + BigInt(amountToStroops(refund.amount) ?? '0'), 0n);
  const selectedRefundableAmount = selectedRefundPayment
    ? formatRefundAmount(BigInt(amountToStroops(selectedRefundPayment.amount) ?? '0') - selectedRefundedAmount)
    : '0';

  // Refetch after sign-in so the owner also receives the private fields
  // (the pre-sign-in copy was fetched without a session).
  const refetchInvoice = useRef(invoiceQuery.refetch);
  refetchInvoice.current = invoiceQuery.refetch;
  useEffect(() => {
    if (sessionToken) void refetchInvoice.current();
  }, [sessionToken]);

  useEffect(() => {
    setDescriptionDraft(invoice?.description ?? '');
  }, [invoice?.id, invoice?.description]);

  // Account-scoped forms/dialogs belong to the previous account: reset
  // them the moment the account changes. The invoice itself is refetched
  // for the new viewer by the load effect above, and seller-only fields
  // stay gated on the new wallet being the signed-in seller.
  const previousWalletRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (
      previousWalletRef.current !== undefined &&
      previousWalletRef.current !== userWallet
    ) {
      setRefundTxHash('');
      setRefundError(null);
      setDuplicateOpen(false);
      setVoidOpen(false);
      setUncollectibleOpen(false);
      setCopyCustomerEmail(false);
    }
    previousWalletRef.current = userWallet;
  }, [userWallet]);

  // Live updates while pending. The stream carries only public fields, and
  // the seller's copy has private ones, so a change refetches the cached
  // queries rather than replacing the invoice with the pushed copy.
  useInvoiceEvents({
    url: invoiceEventsUrl(id),
    enabled: invoice?.status === 'PENDING',
    onSnapshot: (snapshot) => {
      if (snapshot?.invoice?.status && snapshot.invoice.status !== invoice?.status) {
        void invoiceQuery.refetch();
        void paymentInfoQuery.refetch();
      }
    },
    onEvent: () => {
      void invoiceQuery.refetch();
      void paymentInfoQuery.refetch();
    },
    poll: async () => {
      await Promise.all([invoiceQuery.refetch(), paymentInfoQuery.refetch()]);
    },
  });

  useEffect(() => {
    if (invoiceQuery.error && !invoiceQuery.data) {
      toast.error(t('ui.failed.to.load.invoice.eaf5d8'));
      console.error(invoiceQuery.error);
    }
  }, [invoiceQuery.error, invoiceQuery.data]);

  const getPaymentShareUrl = () => `${window.location.origin}/pay/${invoice!.id}`;

  const handleShare = async () => {
    if (!invoice) return;
    const url = getPaymentShareUrl();

    if (navigator.share) {
      try {
        await navigator.share({
          title: 'Quittance Invoice',
          text: `Pay ${invoice.amount} ${invoice.assetCode}`,
          url,
        });
      } catch {
        // User cancelled share
      }
    } else {
      const success = await copyToClipboard(url);
      if (success) {
        toast.success(t('ui.invoice.link.copied.f9e7a0'));
      }
    }
  };

  const handleDownloadProof = async () => {
    if (!isSeller || !invoice) return;
    try {
      await openInvoicePDF(invoice, { sellerPublicKey: userWallet });
      toast.success(t('ui.payment.proof.downloaded'));
    } catch (error) {
      toast.error(proofDownloadErrorMessage(error));
    }
  };

  const handleCopyProofLink = async () => {
    if (!isSeller || !invoice) return;
    try {
      const { url, expiresAt } = await createPayerProofLink(invoice, userWallet);
      if (await copyToClipboard(url)) {
        toast.success(t('ui.proof.link.copied', { expiresAt: formatUtc(expiresAt) }));
      }
    } catch (error) {
      toast.error(proofDownloadErrorMessage(error));
    }
  };

  const handleEscrowAction = async (method: 'release' | 'refund') => {
    if (!invoice || invoice.settlement !== 'escrow' || !isSeller || escrowActing) return;
    const releaseAfter = invoice.releaseAfter
      ? new Date(Number(invoice.releaseAfter) * 1000)
      : null;
    if (releaseAfter && releaseAfter.getTime() > Date.now()) {
      toast.error(`Escrow actions are disabled while the hold period runs. Available after ${releaseAfter.toLocaleString()}.`);
      return;
    }
    setEscrowActing(true);
    try {
      const submitted = await assembleAndSignEscrow(invoice, method, userWallet ?? undefined);
      if (method === 'refund') {
        // The owner-only refund route checks the Soroban refund event over RPC
        // and moves an escrowed invoice to REFUNDED.
        await invoiceApi.refund(id, {
          sellerPublicKey: userWallet ?? '',
          refundTxHash: submitted.hash,
        });
      } else {
        // Verify reads the release event for this invoice key and moves it to PAID.
        await invoiceApi.verify(id, submitted.hash);
      }
      await invoiceQuery.refetch();
      toast.success(method === 'release' ? 'Escrow released' : 'Escrow refunded');
    } catch (error: any) {
      toast.error(error?.response?.data?.error || error?.message || `Could not ${method} escrow`);
    } finally {
      setEscrowActing(false);
    }
  };

  const handleRefund = async () => {
    if (!userWallet || !invoice || !isSeller || !selectedRefundPayment || !invoice.refundReference) return;
    const amountToRefund = refundAmount || selectedRefundableAmount;
    const amount = amountToStroops(amountToRefund);
    const maximum = amountToStroops(selectedRefundableAmount);
    if (!amount || !maximum || BigInt(amount) <= 0n || BigInt(amount) > BigInt(maximum)) {
      toast.error('Enter a positive refund no greater than the selected payment balance');
      return;
    }
    setRefundSending(true);
    try {
      const txHash = await sendPayment(
        selectedRefundPayment.payerPublicKey,
        amountToRefund,
        invoice.refundReference,
        invoice.assetCode,
        invoice.assetIssuer,
      );
      setRefundTxHash(txHash);
      await refundInvoice.mutateAsync({
        id,
        sellerPublicKey: userWallet,
        refundTxHash: txHash,
        paymentTxHash: selectedRefundPayment.txHash,
        refundAmount: amountToRefund,
      });
      setRefundAmount('');
      setRefundClaimableOffer(false);
      setRefundTxHash('');
      setRefundError(null);
      toast.success(t('ui.refund.verified.on.stellar.2e5283'));
    } catch (error: any) {
      if (error?.code === 'DESTINATION_CANNOT_RECEIVE') {
        setRefundClaimableOffer(true);
        toast.warning('The payer cannot receive this asset directly. You can refund to a claimable balance instead.');
        return;
      }
      const message = error.response?.data?.error ?? error.message ?? 'Refund could not be verified';
      setRefundError(message);
      toast.error(message);
    } finally {
      setRefundSending(false);
    }
  };

  const handleClaimableRefund = async () => {
    if (!userWallet || !invoice || !isSeller || !selectedRefundPayment || !invoice.refundReference) return;
    const amountToRefund = refundAmount || selectedRefundableAmount;
    setRefundSending(true);
    try {
      const txHash = await sendRefundClaimableBalance(
        selectedRefundPayment.payerPublicKey,
        amountToRefund,
        invoice.refundReference,
        invoice.assetCode,
        invoice.assetIssuer,
      );
      setRefundTxHash(txHash);
      await refundInvoice.mutateAsync({
        id,
        sellerPublicKey: userWallet,
        refundTxHash: txHash,
        paymentTxHash: selectedRefundPayment.txHash,
        refundAmount: amountToRefund,
      });
      setRefundClaimableOffer(false);
      setRefundAmount('');
      toast.success('Claimable-balance refund submitted and verified');
    } catch (error: any) {
      toast.error(error.response?.data?.error ?? 'Claimable-balance refund could not be verified');
    } finally {
      setRefundSending(false);
    }
  };

  const handleSaveDescription = async () => {
    if (!userWallet || !invoice || !isSeller || invoice.status !== 'PENDING' || savingDescription) return;
    try {
      await updateDescription.mutateAsync({
        id,
        sellerPublicKey: userWallet,
        description: descriptionDraft,
      });
      toast.success(t('ui.invoice.description.updated'));
    } catch (error: any) {
      toast.error(error.response?.data?.error ?? t('ui.could.not.update.invoice'));
    }
  };

  const handleMarkUncollectible = async () => {
    if (!userWallet || !invoice || !isSeller || invoice.status !== 'PENDING' || uncollecting) return;
    try {
      // Optimistic: cached detail/list show UNCOLLECTIBLE immediately,
      // rolled back (and resynced) if the server rejects it.
      await markUncollectible.mutateAsync({ id, sellerPublicKey: userWallet });
      setUncollectibleOpen(false);
      toast.success(t('ui.invoice.marked.uncollectible.8d46ea'));
    } catch (error: any) {
      toast.error(error.response?.data?.error ?? t('ui.could.not.mark.invoice.uncollectible.188deb'));
    }
  };

  const handleVoidInvoice = async () => {
    if (!userWallet || !invoice || !isSeller || invoice.status !== 'PENDING' || voiding) return;
    try {
      // Optimistic, like mark-uncollectible; a void rejected because the
      // invoice was just paid rolls back and resyncs to the server truth.
      await voidInvoice.mutateAsync({ id, sellerPublicKey: userWallet });
      setVoidOpen(false);
      toast.success(t('ui.invoice.voided.641a97'));
    } catch (error: any) {
      toast.error(error.response?.data?.error ?? 'Could not void invoice');
    }
  };

  const handleDuplicate = async () => {
    if (!userWallet || !isSeller || duplicating) return;
    try {
      const result = await duplicateInvoice.mutateAsync({
        id,
        sellerPublicKey: userWallet,
        copyCustomerEmail,
      });
      const duplicatedInvoice = result?.invoice;
      if (!duplicatedInvoice?.id) {
        throw new Error('The duplicated invoice response is invalid');
      }
      setDuplicateOpen(false);
      toast.success(t('ui.invoice.duplicated.af561c'));
      router.push(`/invoice/${duplicatedInvoice.id}`);
    } catch (error: any) {
      toast.error(error.response?.data?.error ?? error.message ?? 'Could not duplicate invoice');
    }
  };

  const handleAnchorProof = async () => {
    if (!userWallet || !invoice || !isSeller || invoice.status !== 'PAID' || anchoring) return;
    setAnchoring(true);
    try {
      const digestResult = await invoiceApi.getProofDigest(id, userWallet);
      const digest = digestResult.data?.receiptDigest?.hex ?? digestResult.data?.digest;
      const scheme = digestResult.data?.receiptDigest?.scheme ?? digestResult.data?.scheme;
      if (typeof digest !== 'string' || !digest) {
        throw new Error('Could not compute the invoice receipt digest');
      }

      const preparedResult = await invoiceApi.prepareAnchorProof(id, digest, userWallet, scheme);
      const contractId = preparedResult.data?.contractId;
      if (typeof contractId !== 'string' || !contractId) {
        throw new Error('Receipt anchoring contract is not configured');
      }

      const txHash =
        unrecordedAnchorTxHash ??
        (await submitAnchorTransaction(contractId, id, digest));
      if (!unrecordedAnchorTxHash) setUnrecordedAnchorTxHash(txHash);
      await anchorInvoice.mutateAsync({ id, sellerPublicKey: userWallet, digest, scheme, txHash });
      setUnrecordedAnchorTxHash(null);
      toast.success(t('ui.proof.anchored.on.chain.8bd05c'));
    } catch (error: any) {
      toast.error(error.response?.data?.error ?? error.message ?? 'Could not anchor proof');
    } finally {
      setAnchoring(false);
    }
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
            aria-label={t('ui.loading.invoice.details.7a51ea')}
          />
          <span className="sr-only">{t('ui.loading.invoice.details.7a51ea')}</span>
        </div>
      </div>
    );
  }

  if (!invoice) {
    return (
      <div className="min-h-screen bg-logo-pattern relative flex items-center justify-center">
        <div className="orb orb-1"></div>
        <div className="orb orb-2"></div>
        <div className="orb orb-3"></div>
        <div className="card text-center max-w-md relative z-10">
          <h2 className="text-2xl font-bold text-red-600 mb-2">{t('ui.invoice.not.found.337b2d')}</h2>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-logo-pattern relative py-8 sm:py-12 px-4">
      <div className="orb orb-1"></div>
      <div className="orb orb-2"></div>
      <div className="orb orb-3"></div>

      <div className="max-w-4xl mx-auto relative z-10">
        <header className="fixed top-0 start-0 end-0 z-50 premium-header border-b border-gray-200">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <button
                onClick={() => router.back()}
                className="btn btn-outline flex items-center gap-2"
                aria-label={t('ui.back.b52b36')}
              >
                <ArrowLeft className="w-5 h-5" aria-hidden="true" />
                <span className="hidden sm:inline">{t('ui.back.b52b36')}</span>
              </button>
              <Link href="/" className="hover:opacity-90 transition-opacity">
                <span className="font-display text-xl tracking-tight text-[var(--ink)]">{t('ui.quittance.4488b8')}</span>
              </Link>
            </div>

            <div className="flex items-center gap-3">
              {!userWallet ? (
                <WalletConnect />
              ) : (
                <UserProfile userWallet={userWallet} />
              )}
              {invoice.status === 'PENDING' && (
                <button
                  onClick={handleShare}
                  className="btn btn-primary flex items-center gap-2"
                  aria-label={t('ui.share.09ca55')}
                >
                  <Share2 className="w-5 h-5" aria-hidden="true" />
                  <span className="hidden sm:inline">{t('ui.share.09ca55')}</span>
                </button>
              )}
              {invoice.status === 'PENDING' &&
                isSeller && (
                  <button
                    type="button"
                    onClick={() => setVoidOpen(true)}
                    disabled={voiding}
                    className="btn btn-outline flex items-center gap-2 text-red-700"
                  >
                    {voiding ? (
                      <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Ban className="w-5 h-5" aria-hidden="true" />
                    )}
                    <span>{t('ui.void.invoice.43748e')}</span>
                  </button>
                )}
              {invoice.status === 'PENDING' && isSeller && (
                  <button
                    type="button"
                    onClick={() => setUncollectibleOpen(true)}
                    disabled={uncollecting}
                    className="btn btn-outline flex items-center gap-2"
                  >
                    {t('ui.mark.invoice.uncollectible.4b763a')}
                  </button>
                )}
              {invoice.status === 'PAID' && isSeller && (
                <button
                  onClick={handleDownloadProof}
                  className="btn btn-primary flex items-center gap-2"
                  aria-label={t('ui.download.proof.869ab2')}
                >
                  <Download className="w-5 h-5" aria-hidden="true" />
                  <span className="hidden sm:inline">{t('ui.download.proof.869ab2')}</span>
                </button>
              )}
              {isSeller && (
                <button
                  onClick={() => setDuplicateOpen(true)}
                  className="btn btn-outline flex items-center gap-2"
                  aria-label={t('ui.duplicate.invoice.80f77a')}
                >
                  <Copy className="w-5 h-5" aria-hidden="true" />
                  <span className="hidden sm:inline">{t('ui.duplicate.972d57')}</span>
                </button>
              )}
            </div>
          </div>
        </header>

        <ConfirmDialog
          open={duplicateOpen}
          title={t('ui.duplicate.invoice.80f77a')}
          description="A new pending invoice will be created with a new ID and payment memo."
          confirmLabel={duplicating ? 'Duplicating…' : 'Duplicate invoice'}
          busy={duplicating}
          onCancel={() => setDuplicateOpen(false)}
          onConfirm={() => void handleDuplicate()}
        >
          <label className="flex items-center gap-3 text-sm text-gray-700 mb-6">
            <input
              type="checkbox"
              checked={copyCustomerEmail}
              onChange={(event) => setCopyCustomerEmail(event.target.checked)}
            />
            {t('ui.copy.client.email.6e1fb7')}
          </label>
        </ConfirmDialog>
        <ConfirmDialog
          open={voidOpen}
          title={t('ui.void.this.invoice.13cd95')}
          description="The payer will no longer be able to pay this invoice. This cannot be undone."
          confirmLabel={voiding ? 'Voiding…' : 'Void invoice'}
          busy={voiding}
          danger
          onCancel={() => setVoidOpen(false)}
          onConfirm={() => void handleVoidInvoice()}
        />
        <ConfirmDialog
          open={uncollectibleOpen}
          title={t('ui.mark.invoice.uncollectible.e0997c')}
          description={t('ui.the.payer.will.see.this.status.confirm.only.if.t.ad2716')}
          confirmLabel={uncollecting ? t('ui.saving.invoice') : t('ui.confirm.uncollectible')}
          busy={uncollecting}
          onCancel={() => {
            if (!uncollecting) setUncollectibleOpen(false);
          }}
          onConfirm={() => void handleMarkUncollectible()}
        />

        <main id="main" className="pt-20">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 sm:gap-8">
            <div className="card">
              <h2 className="text-3xl font-bold text-gray-900 mb-8">{t('ui.invoice.details.397a6f')}</h2>

              <div className="space-y-5">
                <div className="border-b pb-4">
                  <p className="text-sm text-gray-600 mb-1">{t('ui.seller.ec3ef0')}</p>
                  {invoice.sellerName && <p className="text-gray-900">{invoice.sellerName}</p>}
                  {isSeller && invoice.sellerEmail && <p className="text-sm text-gray-700">{invoice.sellerEmail}</p>}
                  <p className="font-mono text-sm text-gray-900" title={invoice.sellerPublicKey}>
                    {invoice.sellerPublicKey.slice(0, 8)}…{invoice.sellerPublicKey.slice(-8)}
                  </p>
                </div>
                <div className="bg-gradient-to-br from-gray-50 to-slate-50 p-5 rounded-2xl border border-gray-200/50">
                  <p className="text-xs text-gray-600 mb-2 font-semibold uppercase tracking-wide">{t('ui.invoice.number.775468')}</p>
                  <p className="font-mono text-sm text-gray-900 break-all">{invoice.invoiceNumber?.trim() || invoice.id}</p>
                </div>

                <div className="bg-gradient-to-br from-cyan-50 to-blue-50 p-6 rounded-2xl border-2 border-cyan-200/50 shadow-lg">
                  <p className="text-xs text-gray-600 mb-3 font-semibold uppercase tracking-wide">{t('ui.amount.43dc85')}</p>
                  <div className="flex items-center gap-3">
                    <AssetLogo code={invoice.assetCode} size={40} showName={false} />
                    <p className="text-4xl sm:text-5xl font-bold bg-gradient-to-r from-cyan-600 to-blue-600 bg-clip-text text-transparent">
                      {formatInvoiceAmount(invoice.amount)}{' '}
                      <span className="text-2xl">{invoice.assetCode}</span>
                    </p>
                  </div>
                </div>

                {(invoice.lineItems?.length ?? 0) > 0 && (
                  <div className="bg-white border border-gray-200 rounded-2xl p-5">
                    <p className="text-xs text-gray-600 mb-3 font-semibold uppercase tracking-wide">{t('ui.line.items.7cea20')}</p>
                    <div className="space-y-3">
                      {invoice.lineItems!.map((line, index: number) => (
                        <div key={`${line.label}-${index}`} className="grid grid-cols-[1fr_auto] gap-3 border-b last:border-b-0 pb-3 last:pb-0">
                          <div>
                            <p className="font-medium text-gray-900">{line.label}</p>
                            <p className="text-xs text-gray-500">
                              {line.quantity} × {formatInvoiceAmount(line.unitPrice)} {invoice.assetCode}
                            </p>
                          </div>
                          <p className="font-semibold text-gray-900">
                            {formatLineTotal(line.quantity, line.unitPrice)} {invoice.assetCode}
                          </p>
                        </div>
                      ))}
                    </div>
                    <div className="border-t mt-3 pt-3 flex justify-between font-bold">
                      <span>{t('ui.total.b25928')}</span>
                      <span>{formatInvoiceAmount(invoice.amount)} {invoice.assetCode}</span>
                    </div>
                  </div>
                )}

                {invoice.status === 'PAID' && isSeller && (
                  <button
                    type="button"
                    onClick={handleDownloadProof}
                    className="btn btn-primary w-full flex items-center justify-center gap-2"
                    aria-label={t('ui.download.proof.869ab2')}
                  >
                    <Download className="w-5 h-5" aria-hidden="true" />
                    {t('ui.download.proof.869ab2')}
                  </button>
                )}

                {invoice.status === 'PAID' && isSeller && (
                  <button
                    type="button"
                    onClick={handleCopyProofLink}
                    className="btn btn-outline w-full flex items-center justify-center gap-2"
                    aria-label={t('ui.copy.proof.link.payer')}
                    title={t('ui.copy.proof.link.payer.title')}
                  >
                    <Copy className="w-5 h-5" aria-hidden="true" />
                    {t('ui.copy.proof.link.payer')}
                  </button>
                )}

                {invoice.status === 'PAID' && (
                  <Link
                    href={`/verify/${encodeURIComponent(invoice.id)}`}
                    className="btn btn-outline w-full flex items-center justify-center gap-2"
                  >
                    <ShieldCheck className="w-5 h-5" aria-hidden="true" />
                    {t('verify.link.invoice')}
                  </Link>
                )}

                {invoice.status === 'PAID' && isSeller && !invoice.anchoringTxHash && (
                  <>
                    {unrecordedAnchorTxHash && (
                      <p className="font-mono text-xs break-all" role="status" aria-live="polite">
                        Confirmed transaction; retry saving this hash: {unrecordedAnchorTxHash}
                      </p>
                    )}
                    <button
                      type="button"
                      onClick={handleAnchorProof}
                      disabled={anchoring}
                      className="btn btn-outline w-full flex items-center justify-center gap-2"
                      aria-label={t('ui.anchor.proof.8c673b')}
                    >
                      {anchoring ? (
                        <>
                          <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
                          {t('ui.anchoring.3baf2b')}
                        </>
                      ) : (
                        unrecordedAnchorTxHash ? 'Retry saving confirmed anchor' : 'Anchor Proof On Chain'
                      )}
                    </button>
                  </>
                )}

                {invoice.anchoringTxHash && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">{t('ui.proof.anchored.on.chain.8bd05c')}</p>
                    <p className="font-mono text-sm text-gray-900 break-all">{invoice.anchoringTxHash}</p>
                  </div>
                )}

                {invoice.description && !(isSeller && invoice.status === 'PENDING') && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">{t('ui.description.55f8eb')}</p>
                    <p className="text-gray-900">{invoice.description}</p>
                  </div>
                )}

                {isSeller && invoice.status === 'PENDING' && (
                  <form
                    className="border-b pb-4 space-y-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleSaveDescription();
                    }}
                  >
                    <label htmlFor="invoice-description" className="text-sm text-gray-600">
                      {t('ui.description.55f8eb')}
                    </label>
                    <textarea
                      id="invoice-description"
                      value={descriptionDraft}
                      onChange={(event) => setDescriptionDraft(event.target.value)}
                      className="input w-full"
                      maxLength={500}
                      rows={3}
                    />
                    <button type="submit" className="btn btn-primary" disabled={savingDescription}>
                      {savingDescription ? t('ui.saving.invoice') : t('ui.save.description')}
                    </button>
                  </form>
                )}

                {invoice.customerName && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">{t('ui.client.1bdd79')}</p>
                    <p className="text-gray-900">{invoice.customerName}</p>
                  </div>
                )}

                {invoice.customerEmail && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">{t('ui.client.email.d1b1fc')}</p>
                    <p className="text-gray-900">{invoice.customerEmail}</p>
                  </div>
                )}

                <div className="border-b pb-4">
                  <p className="text-sm text-gray-600 mb-1">{t('ui.memo.1fd79b')}</p>
                  <p className="font-mono text-sm text-gray-900">{invoice.memo}</p>
                </div>

                <div className="border-b pb-4">
                  <p className="text-sm text-gray-600 mb-1">{t('ui.created.utc.729350')}</p>
                  <p className="text-gray-900" data-testid="invoice-created-utc">{formatUtc(invoice.createdAt)}</p>
                </div>

                {invoice.paidAt && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">{t('ui.paid.utc.aee07b')}</p>
                    <p className="text-gray-900" data-testid="invoice-paid-utc">{formatUtc(invoice.paidAt)}</p>
                  </div>
                )}

                {invoice.ledger && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">{t('ui.ledger.1aa2f3')}</p>
                    <p className="font-mono text-sm text-gray-900">{invoice.ledger}</p>
                  </div>
                )}

                {invoice.payerPublicKey && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">{t('ui.payer.9b33e0')}</p>
                    <p className="font-mono text-sm text-gray-900">{invoice.payerPublicKey}</p>
                  </div>
                )}

                {invoice.refundTxHash && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">{t('ui.refund.transaction.29a7e2')}</p>
                    <p className="font-mono text-sm text-gray-900 break-all">{invoice.refundTxHash}</p>
                    {invoice.refundedAt && <p className="mt-1 text-sm text-gray-600">Refunded {formatDate(invoice.refundedAt)}</p>}
                  </div>
                )}

                {invoice.status === 'PENDING' && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">{t('ui.expires.in.d94012')}</p>
                    <Countdown expiresAt={invoice.expiresAt} className="text-gray-900 font-semibold" />
                  </div>
                )}

                {invoice.expiryExtended ? (
                  <>
                    <div className="border-b pb-4">
                      <p className="text-sm text-gray-600 mb-1">{t('ui.original.expiry.9ccce4')}</p>
                      <p className="text-gray-900">{formatDate(invoice.originalExpiresAt)}</p>
                    </div>
                    <div className="border-b pb-4">
                      <p className="text-sm text-gray-600 mb-1">{t('ui.extended.expiry.64eec2')}</p>
                      <p className="text-gray-900 font-semibold">{formatDate(invoice.expiresAt)}</p>
                    </div>
                  </>
                ) : (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">{t('ui.expires.at.764a14')}</p>
                    <p className="text-gray-900">{formatDate(invoice.expiresAt)}</p>
                  </div>
                )}

              </div>
            </div>

            <div className="space-y-6">
              {isOwnerWallet && !signedIn && (
                <div className="card">
                  <SellerSignIn
                    variant="inline"
                    onSignIn={() => void signIn()}
                    signingIn={signingIn}
                    failed={signInFailed}
                  />
                </div>
              )}

              {invoice.status !== 'PAID' && (
                <PaymentStatus
                  status={invoice.status}
                  txHash={invoice.status === 'REFUNDED' || invoice.status === 'PARTIALLY_REFUNDED'
                    ? invoice.refundTxHash
                    : invoice.paymentTxHash}
                />
              )}

              {invoice.status === 'PAID' && (
                <PaymentReceipt invoice={invoice} userWallet={userWallet} />
              )}

              {invoice.settlement === 'escrow' && invoice.status === 'ESCROWED' && isSeller && (
                <div className="card">
                  <h3 className="text-lg font-semibold mb-2">{t('ui.escrow.actions.title')}</h3>
                  {(() => {
                    const releaseAt = invoice.releaseAfter ? Number(invoice.releaseAfter) * 1000 : 0;
                    const held = releaseAt > Date.now();
                    return (
                      <>
                        <p className="text-sm text-gray-600 mb-3">
                          {held
                            ? t('ui.escrow.actions.holdRunning', { date: new Date(releaseAt).toLocaleString() })
                            : t('ui.escrow.actions.holdElapsed')}
                        </p>
                        <div className="grid gap-2">
                          <button type="button" className="btn btn-primary w-full" disabled={escrowActing || held}
                            aria-disabled={escrowActing || held}
                            title={held ? t('ui.escrow.actions.releaseTitle', { date: new Date(releaseAt).toLocaleString() }) : undefined}
                            onClick={() => void handleEscrowAction('release')}>
                            {escrowActing ? t('ui.escrow.actions.submitting') : t('ui.escrow.actions.release')}
                          </button>
                          <button type="button" className="btn btn-outline w-full" disabled={escrowActing || held}
                            aria-disabled={escrowActing || held}
                            title={held ? t('ui.escrow.actions.refundTitle', { date: new Date(releaseAt).toLocaleString() }) : undefined}
                            onClick={() => void handleEscrowAction('refund')}>
                            {t('ui.escrow.actions.refund')}
                          </button>
                        </div>
                      </>
                    );
                  })()}
                </div>
              )}

              {invoice.settlement !== 'escrow' && (invoice.status === 'PAID' || invoice.status === 'PARTIALLY_REFUNDED') && isSeller && (
                <div className="card">
                  <h3 className="text-lg font-semibold mb-2">{t('ui.record.a.refund.68f6f7')}</h3>
                  <p className="text-sm text-gray-600 mb-4">
                    Send a refund from this seller wallet. Refund reference: <code>{invoice.refundReference}</code>.
                  </p>
                  {refundPayments.length > 1 && (
                    <label className="block text-sm font-medium text-gray-700 mb-3">
                      {t('ui.refund.payment.to.refund')}
                      <select
                        className="input w-full mt-1"
                        value={selectedRefundPayment?.txHash ?? ''}
                        onChange={(event) => {
                          const payment = refundPayments.find((entry: any) => entry.txHash === event.target.value);
                          setRefundPaymentTxHash(event.target.value);
                          if (payment) {
                            const already = (invoice.refunds ?? [])
                              .filter((refund: any) => refund.paymentTxHash === payment.txHash)
                              .reduce((sum: bigint, refund: any) => sum + BigInt(amountToStroops(refund.amount) ?? '0'), 0n);
                            setRefundAmount(formatRefundAmount(BigInt(amountToStroops(payment.amount) ?? '0') - already));
                          }
                        }}
                      >
                        {refundPayments.map((payment: any) => (
                          <option key={payment.txHash} value={payment.txHash}>
                            {payment.amount} {invoice.assetCode} · {payment.payerPublicKey}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {selectedRefundPayment && (
                    <p className="text-xs text-gray-600 mb-2">
                      Refunding {selectedRefundPayment.payerPublicKey}; up to {selectedRefundableAmount} {invoice.assetCode} remains for this payment.
                    </p>
                  )}
                  <label htmlFor="refund-amount" className="block text-sm font-medium text-gray-700 mb-1">
                    {t('ui.refund.amount')}
                  </label>
                  <input
                    id="refund-amount"
                    type="number"
                    min="0.0000001"
                    max={selectedRefundableAmount}
                    step="0.0000001"
                    value={refundAmount || selectedRefundableAmount}
                    onChange={(event) => setRefundAmount(event.target.value)}
                    className="input w-full"
                    aria-label={t('ui.refund.amount')}
                  />
                  {refundError && (
                    <p role="alert" className="mt-2 text-sm text-red-700">{refundError}</p>
                  )}
                  <button type="button" onClick={() => void handleRefund()} disabled={refunding || !selectedRefundPayment || selectedRefundableAmount === '0'} className="btn btn-primary w-full mt-3">
                    {refunding ? 'Building and submitting refund…' : 'Build, sign, and verify refund'}
                  </button>
                  {refundTxHash && <p className="mt-2 text-xs font-mono break-all">Submitted transaction: {refundTxHash}</p>}
                  {refundClaimableOffer && (
                    <div className="mt-3 rounded-lg border border-cyan-200 bg-cyan-50 p-3">
                      <p className="text-sm text-cyan-900">
                        This records the refund as funds claimable by the original payer, even if their account is currently unfunded.
                      </p>
                      <button
                        type="button"
                        onClick={() => void handleClaimableRefund()}
                        disabled={refunding}
                        className="btn btn-primary w-full mt-2"
                      >
                        {t('ui.refund.claimable.submit')}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {invoice.status === 'PENDING' && paymentInfo && (
                <div className="card">
                  <h3 className="text-lg font-semibold mb-4 text-center">
                    {t('ui.payment.qr.code.7260f7')}
                  </h3>
                  <PaymentQrCodes
                    paymentUrl={paymentInfo.paymentUrl}
                    stellarPaymentUri={
                      paymentInfo.stellarPaymentUri ??
                      buildStellarPaymentUri(
                        invoice.sellerMuxedAddress ?? invoice.sellerPublicKey,
                        invoice.amount.toString(),
                        invoice.assetCode,
                        invoice.memo,
                        invoice.assetIssuer
                      )
                    }
                    stellarTxUri={
                      paymentInfo.stellarTxUri ??
                      buildStellarTxUri({
                        invoiceId: invoice.id,
                        destination: invoice.sellerMuxedAddress ?? invoice.sellerPublicKey,
                        amount: invoice.amount.toString(),
                        assetCode: invoice.assetCode,
                        assetIssuer: invoice.assetIssuer,
                        memo: invoice.memo,
                        expiresAt: invoice.expiresAt,
                      })
                    }
                    size={200}
                  />
                  <Link
                    href={`/pay/${invoice.id}`}
                    className="btn btn-primary w-full mt-4"
                  >
                    {t('ui.go.to.payment.page.f9bde4')}
                  </Link>
                </div>
              )}
            </div>
          </div>
          {isSeller && <UnmatchedPaymentsPanel invoiceId={invoice.id} />}
        </main>
      </div>
    </div>
  );
}
