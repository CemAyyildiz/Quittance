'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { invoiceApi, invoiceEventsUrl } from '@/lib/api';
import { sendPayment, claimClaimableBalance, sendRefundClaimableBalance } from '@/lib/stellar';
import PaymentQrCodes from '@/components/PaymentQrCodes';
import { buildStellarPaymentUri } from '@/lib/stellar-payment-uri';
import PaymentStatus from '@/components/PaymentStatus';
import WalletConnect from '@/components/WalletConnect';
import UserProfile from '@/components/UserProfile';
import PaymentReceipt from '@/components/PaymentReceipt';
import StatusHistory, { type StatusHistoryRow } from '@/components/StatusHistory';
import AssetLogo from '@/components/AssetLogo';
import { formatAmount, formatDate, copyToClipboard } from '@/lib/utils';
import { formatUtc } from '@/lib/formatUtc';
import { openInvoicePDF } from '@/lib/export';
import { submitAnchorTransaction } from '@/lib/anchor';
import { useCountdown } from '@/lib/useCountdown';
import { useInvoiceEvents } from '@/lib/useInvoiceEvents';
import { ArrowLeft, Share2, Loader2, Download, Copy, Ban } from 'lucide-react';
import { toast } from 'sonner';
import { amountToStroops } from '@/lib/formatStroops';

function formatRefundAmount(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const fraction = (stroops % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export default function InvoiceDetailPage() {
  const params = useParams();
  const router = useRouter();
  const id = params.id as string;

  const [invoice, setInvoice] = useState<any>(null);
  const [paymentInfo, setPaymentInfo] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [voiding, setVoiding] = useState(false);
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const [copyCustomerEmail, setCopyCustomerEmail] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const [anchoring, setAnchoring] = useState(false);
  const [userWallet, setUserWallet] = useState<string | null>(null);
  const [refundTxHash, setRefundTxHash] = useState('');
  const [refunding, setRefunding] = useState(false);
  const [refundPaymentTxHash, setRefundPaymentTxHash] = useState('');
  const [refundAmount, setRefundAmount] = useState('');
  const [refundClaimableOffer, setRefundClaimableOffer] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const timeRemaining = useCountdown(invoice?.status === 'PENDING' ? invoice.expiresAt : null);
  const isSeller =
    Boolean(userWallet) &&
    Boolean(invoice) &&
    userWallet!.toLowerCase() === String(invoice?.sellerPublicKey ?? '').toLowerCase();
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

  useEffect(() => {
    void loadInvoice(userWallet ?? undefined);
  }, [id, userWallet]);

  // Live updates while pending. The stream carries only public fields, and
  // the seller's copy has private ones, so a change triggers one refetch
  // rather than replacing the invoice with the pushed copy.
  useInvoiceEvents({
    url: invoiceEventsUrl(id),
    enabled: invoice?.status === 'PENDING',
    onSnapshot: (snapshot) => {
      if (snapshot?.invoice?.status && snapshot.invoice.status !== invoice?.status) {
        void loadInvoice(userWallet ?? undefined);
      }
    },
    onEvent: () => {
      void loadInvoice(userWallet ?? undefined);
    },
    poll: () => loadInvoice(userWallet ?? undefined),
  });

  const loadInvoice = async (sellerPublicKey?: string) => {
    try {
      const [invoiceResult, paymentResult] = await Promise.all([
        invoiceApi.getById(id, sellerPublicKey),
        invoiceApi.getPaymentInfo(id),
      ]);

      setInvoice(invoiceResult.data);
      setPaymentInfo(paymentResult.data);
    } catch (error) {
      toast.error('Failed to load invoice');
      console.error(error);
    } finally {
      setLoading(false);
    }
  };

  const getPaymentShareUrl = () => `${window.location.origin}/pay/${invoice.id}`;

  const handleShare = async () => {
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
        toast.success('Invoice link copied');
      }
    }
  };

  const handleDownloadProof = () => {
    if (!isSeller) return;
    openInvoicePDF(invoice);
    toast.success('Opening payment proof');
  };

  const handleRefund = async () => {
    if (!userWallet || !isSeller || !selectedRefundPayment || !invoice.refundReference) return;
    const amountToRefund = refundAmount || selectedRefundableAmount;
    const amount = amountToStroops(amountToRefund);
    const maximum = amountToStroops(selectedRefundableAmount);
    if (!amount || !maximum || BigInt(amount) > BigInt(maximum)) {
      toast.error('Enter a positive refund no greater than the selected payment balance');
      return;
    }
    setRefunding(true);
    try {
      const txHash = await sendPayment(
        selectedRefundPayment.payerPublicKey,
        amountToRefund,
        invoice.refundReference,
        invoice.assetCode,
        invoice.assetIssuer,
      );
      setRefundTxHash(txHash);
      const result = await invoiceApi.refund(id, {
        sellerPublicKey: userWallet,
        refundTxHash: txHash,
        paymentTxHash: selectedRefundPayment.txHash,
        refundAmount: amountToRefund,
      });
      setInvoice(result.data);
      setRefundTxHash('');
      setRefundAmount('');
      toast.success('Refund submitted and verified on Stellar');
    } catch (error: any) {
      if (error?.code === 'DESTINATION_CANNOT_RECEIVE') {
        setRefundClaimableOffer(true);
        toast.warning('The payer cannot receive this asset directly. You can refund to a claimable balance instead.');
        return;
      }
      toast.error(error.response?.data?.error ?? 'Refund could not be verified');
    } finally {
      setRefunding(false);
    }
  };

  const handleClaimableRefund = async () => {
    if (!userWallet || !isSeller || !selectedRefundPayment || !invoice.refundReference) return;
    const amountToRefund = refundAmount || selectedRefundableAmount;
    setRefunding(true);
    try {
      const txHash = await sendRefundClaimableBalance(
        selectedRefundPayment.payerPublicKey,
        amountToRefund,
        invoice.refundReference,
        invoice.assetCode,
        invoice.assetIssuer,
      );
      const result = await invoiceApi.refund(id, {
        sellerPublicKey: userWallet,
        refundTxHash: txHash,
        paymentTxHash: selectedRefundPayment.txHash,
        refundAmount: amountToRefund,
      });
      setInvoice(result.data);
      setRefundClaimableOffer(false);
      setRefundAmount('');
      toast.success('Claimable-balance refund submitted and verified');
    } catch (error: any) {
      toast.error(error.response?.data?.error ?? 'Claimable-balance refund could not be verified');
    } finally {
      setRefunding(false);
    }
  };

  const handleClaim = async () => {
    if (!invoice?.claimableBalanceId || !userWallet || !isSeller) return;
    setClaiming(true);
    try {
      const txHash = await claimClaimableBalance(
        invoice.claimableBalanceId,
        invoice.assetCode,
        invoice.assetIssuer,
      );
      await invoiceApi.verifyClaimable(invoice.id, txHash, userWallet);
      toast.success('Claimable balance claimed');
      await loadInvoice(userWallet);
    } catch (error) {
      toast.error('Could not claim the balance', {
        description: error instanceof Error ? error.message : 'Try again.',
      });
    } finally {
      setClaiming(false);
    }
  };

  const handleVoidInvoice = async () => {
    if (!userWallet || !isSeller || invoice.status !== 'PENDING' || voiding) return;
    setVoiding(true);
    try {
      const result = await invoiceApi.cancel(id, userWallet);
      setInvoice(result.data);
      toast.success('Invoice voided');
    } catch (error: any) {
      toast.error(error.response?.data?.error ?? 'Could not void invoice');
    } finally {
      setVoiding(false);
    }
  };

  const handleDuplicate = async () => {
    if (!userWallet || !isSeller || duplicating) return;
    setDuplicating(true);
    try {
      const result = await invoiceApi.duplicate(id, {
        sellerPublicKey: userWallet,
        copyCustomerEmail,
      });
      const duplicatedInvoice = result.data?.invoice;
      if (!duplicatedInvoice?.id) {
        throw new Error('The duplicated invoice response is invalid');
      }
      setDuplicateOpen(false);
      toast.success('Invoice duplicated');
      router.push(`/invoice/${duplicatedInvoice.id}`);
    } catch (error: any) {
      toast.error(error.response?.data?.error ?? error.message ?? 'Could not duplicate invoice');
    } finally {
      setDuplicating(false);
    }
  };

  const handleAnchorProof = async () => {
    if (!userWallet || !isSeller || invoice.status !== 'PAID' || anchoring) return;
    setAnchoring(true);
    try {
      const digestResult = await invoiceApi.getProofDigest(id, userWallet);
      const digest = digestResult.data?.digest;
      if (typeof digest !== 'string' || !digest) {
        throw new Error('Could not compute the invoice proof digest');
      }

      const preparedResult = await invoiceApi.prepareAnchorProof(id, digest, userWallet);
      const contractId = preparedResult.data?.contractId;
      if (typeof contractId !== 'string' || !contractId) {
        throw new Error('Receipt anchoring contract is not configured');
      }

      const txHash = await submitAnchorTransaction(contractId, id, digest);
      const result = await invoiceApi.anchorProof(id, {
        digest,
        txHash,
        sellerPublicKey: userWallet,
      });
      setInvoice(result.data);
      toast.success('Proof anchored on chain');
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
            aria-label="Loading invoice details"
          />
          <span className="sr-only">Loading invoice details</span>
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
          <h2 className="text-2xl font-bold text-red-600 mb-2">Invoice Not Found</h2>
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
        <header className="fixed top-0 left-0 right-0 z-50 premium-header border-b border-gray-200">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <button
                onClick={() => router.back()}
                className="btn btn-outline flex items-center gap-2"
                aria-label="Back"
              >
                <ArrowLeft className="w-5 h-5" aria-hidden="true" />
                <span className="hidden sm:inline">Back</span>
              </button>
              <Link href="/" className="hover:opacity-90 transition-opacity">
                <span className="font-display text-xl tracking-tight text-[var(--ink)]">Quittance</span>
              </Link>
            </div>

            <div className="flex items-center gap-3">
              {!userWallet ? (
                <WalletConnect onConnect={setUserWallet} />
              ) : (
                <UserProfile userWallet={userWallet} onDisconnect={() => setUserWallet(null)} />
              )}
              {invoice.status === 'PENDING' && (
                <button
                  onClick={handleShare}
                  className="btn btn-primary flex items-center gap-2"
                  aria-label="Share"
                >
                  <Share2 className="w-5 h-5" aria-hidden="true" />
                  <span className="hidden sm:inline">Share</span>
                </button>
              )}
              {invoice.status === 'PENDING' &&
                userWallet === invoice.sellerPublicKey && (
                  <button
                    type="button"
                    onClick={() => void handleVoidInvoice()}
                    disabled={voiding}
                    className="btn btn-outline flex items-center gap-2 text-red-700"
                  >
                    {voiding ? (
                      <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Ban className="w-5 h-5" aria-hidden="true" />
                    )}
                    <span>Void Invoice</span>
                  </button>
                )}
              {invoice.status === 'PAID' && isSeller && (
                <button
                  onClick={handleDownloadProof}
                  className="btn btn-primary flex items-center gap-2"
                  aria-label="Download Proof"
                >
                  <Download className="w-5 h-5" aria-hidden="true" />
                  <span className="hidden sm:inline">Download Proof</span>
                </button>
              )}
              {userWallet === invoice.sellerPublicKey && (
                <button
                  onClick={() => setDuplicateOpen(true)}
                  className="btn btn-outline flex items-center gap-2"
                  aria-label="Duplicate invoice"
                >
                  <Copy className="w-5 h-5" aria-hidden="true" />
                  <span className="hidden sm:inline">Duplicate</span>
                </button>
              )}
            </div>
          </div>
        </header>

        {duplicateOpen && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 px-4" role="dialog" aria-modal="true" aria-labelledby="duplicate-title">
            <div className="card w-full max-w-md">
              <h2 id="duplicate-title" className="text-xl font-bold text-gray-900 mb-3">Duplicate invoice</h2>
              <p className="text-sm text-gray-600 mb-5">A new pending invoice will be created with a new ID and payment memo.</p>
              <label className="flex items-center gap-3 text-sm text-gray-700 mb-6">
                <input
                  type="checkbox"
                  checked={copyCustomerEmail}
                  onChange={(event) => setCopyCustomerEmail(event.target.checked)}
                />
                Copy client email
              </label>
              <div className="flex justify-end gap-3">
                <button type="button" className="btn btn-outline" onClick={() => setDuplicateOpen(false)} disabled={duplicating}>Cancel</button>
                <button type="button" className="btn btn-primary" onClick={handleDuplicate} disabled={duplicating}>
                  {duplicating ? 'Duplicating…' : 'Duplicate invoice'}
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="pt-20">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 sm:gap-8">
            <div className="card">
              <h2 className="text-3xl font-bold text-gray-900 mb-8">Invoice Details</h2>

              <div className="space-y-5">
                <div className="border-b pb-4">
                  <p className="text-sm text-gray-600 mb-1">Seller</p>
                  {invoice.sellerName && <p className="text-gray-900">{invoice.sellerName}</p>}
                  {isSeller && invoice.sellerEmail && <p className="text-sm text-gray-700">{invoice.sellerEmail}</p>}
                  <p className="font-mono text-sm text-gray-900" title={invoice.sellerPublicKey}>
                    {invoice.sellerPublicKey.slice(0, 8)}…{invoice.sellerPublicKey.slice(-8)}
                  </p>
                </div>
                <div className="bg-gradient-to-br from-gray-50 to-slate-50 p-5 rounded-2xl border border-gray-200/50">
                  <p className="text-xs text-gray-600 mb-2 font-semibold uppercase tracking-wide">Invoice Number</p>
                  <p className="font-mono text-sm text-gray-900 break-all">{invoice.invoiceNumber?.trim() || invoice.id}</p>
                </div>

                <div className="bg-gradient-to-br from-cyan-50 to-blue-50 p-6 rounded-2xl border-2 border-cyan-200/50 shadow-lg">
                  <p className="text-xs text-gray-600 mb-3 font-semibold uppercase tracking-wide">Amount</p>
                  <div className="flex items-center gap-3">
                    <AssetLogo code={invoice.assetCode} size={40} showName={false} />
                    <p className="text-4xl sm:text-5xl font-bold bg-gradient-to-r from-cyan-600 to-blue-600 bg-clip-text text-transparent">
                      {formatAmount(invoice.amount, 7)}{' '}
                      <span className="text-2xl">{invoice.assetCode}</span>
                    </p>
                  </div>
                </div>

                {invoice.lineItems?.length > 0 && (
                  <div className="bg-white border border-gray-200 rounded-2xl p-5">
                    <p className="text-xs text-gray-600 mb-3 font-semibold uppercase tracking-wide">Line Items</p>
                    <div className="space-y-3">
                      {invoice.lineItems.map((line: any, index: number) => (
                        <div key={`${line.label}-${index}`} className="grid grid-cols-[1fr_auto] gap-3 border-b last:border-b-0 pb-3 last:pb-0">
                          <div>
                            <p className="font-medium text-gray-900">{line.label}</p>
                            <p className="text-xs text-gray-500">
                              {line.quantity} × {formatAmount(line.unitPrice, 7)} {invoice.assetCode}
                            </p>
                          </div>
                          <p className="font-semibold text-gray-900">
                            {formatAmount(Number(line.quantity) * Number(line.unitPrice), 7)} {invoice.assetCode}
                          </p>
                        </div>
                      ))}
                    </div>
                    <div className="border-t mt-3 pt-3 flex justify-between font-bold">
                      <span>Total</span>
                      <span>{formatAmount(invoice.amount, 7)} {invoice.assetCode}</span>
                    </div>
                  </div>
                )}

                {invoice.status === 'PAID' && isSeller && (
                  <button
                    type="button"
                    onClick={handleDownloadProof}
                    className="btn btn-primary w-full flex items-center justify-center gap-2"
                    aria-label="Download Proof"
                  >
                    <Download className="w-5 h-5" aria-hidden="true" />
                    Download Proof
                  </button>
                )}

                {invoice.status === 'PAID' && isSeller && !invoice.anchoringTxHash && (
                  <button
                    type="button"
                    onClick={handleAnchorProof}
                    disabled={anchoring}
                    className="btn btn-outline w-full flex items-center justify-center gap-2"
                    aria-label="Anchor Proof"
                  >
                    {anchoring ? (
                      <>
                        <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
                        Anchoring...
                      </>
                    ) : (
                      'Anchor Proof On Chain'
                    )}
                  </button>
                )}

                {invoice.anchoringTxHash && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">Proof anchored on chain</p>
                    <p className="font-mono text-sm text-gray-900 break-all">{invoice.anchoringTxHash}</p>
                  </div>
                )}

                {invoice.description && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">Description</p>
                    <p className="text-gray-900">{invoice.description}</p>
                  </div>
                )}

                {invoice.customerName && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">Client</p>
                    <p className="text-gray-900">{invoice.customerName}</p>
                  </div>
                )}

                {invoice.customerEmail && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">Client Email</p>
                    <p className="text-gray-900">{invoice.customerEmail}</p>
                  </div>
                )}

                <div className="border-b pb-4">
                  <p className="text-sm text-gray-600 mb-1">Memo</p>
                  <p className="font-mono text-sm text-gray-900">{invoice.memo}</p>
                </div>

                <div className="border-b pb-4">
                  <p className="text-sm text-gray-600 mb-1">Created (UTC)</p>
                  <p className="text-gray-900" data-testid="invoice-created-utc">{formatUtc(invoice.createdAt)}</p>
                </div>

                {invoice.paidAt && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">Paid (UTC)</p>
                    <p className="text-gray-900" data-testid="invoice-paid-utc">{formatUtc(invoice.paidAt)}</p>
                  </div>
                )}

                {invoice.ledger && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">Ledger</p>
                    <p className="font-mono text-sm text-gray-900">{invoice.ledger}</p>
                  </div>
                )}

                {invoice.payerPublicKey && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">Payer</p>
                    <p className="font-mono text-sm text-gray-900">{invoice.payerPublicKey}</p>
                  </div>
                )}

                {invoice.refunds?.length > 0 && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">
                      Refunds ({invoice.refundedAmount} / {invoice.amount} {invoice.assetCode})
                    </p>
                    {invoice.refunds.map((refund: any) => (
                      <p key={refund.txHash} className="font-mono text-xs text-gray-900 break-all">
                        {refund.amount} · {refund.txHash}
                      </p>
                    ))}
                  </div>
                )}

                {invoice.status === 'PENDING' && (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">Expires In</p>
                    <p className="text-gray-900 font-semibold">
                      {timeRemaining}
                    </p>
                  </div>
                )}

                {invoice.expiryExtended ? (
                  <>
                    <div className="border-b pb-4">
                      <p className="text-sm text-gray-600 mb-1">Original Expiry</p>
                      <p className="text-gray-900">{formatDate(invoice.originalExpiresAt)}</p>
                    </div>
                    <div className="border-b pb-4">
                      <p className="text-sm text-gray-600 mb-1">Extended Expiry</p>
                      <p className="text-gray-900 font-semibold">{formatDate(invoice.expiresAt)}</p>
                    </div>
                  </>
                ) : (
                  <div className="border-b pb-4">
                    <p className="text-sm text-gray-600 mb-1">Expires At</p>
                    <p className="text-gray-900">{formatDate(invoice.expiresAt)}</p>
                  </div>
                )}

              </div>
            </div>

            <div className="space-y-6">
              {invoice.status !== 'PAID' && (
                <PaymentStatus
                  status={invoice.status}
                  txHash={invoice.status === 'REFUNDED' || invoice.status === 'PARTIALLY_REFUNDED'
                    ? invoice.refundTxHash
                    : invoice.paymentTxHash}
                />
              )}

              {invoice.status === 'CLAIMABLE' && (
                <div className="card">
                  <h3 className="text-lg font-semibold mb-2">Funds waiting for seller</h3>
                  <p className="text-sm text-gray-600 mb-3">
                    The payer secured {invoice.amount} {invoice.assetCode} in a Stellar claimable balance.
                    Claim it to complete this invoice.
                  </p>
                  {invoice.claimableReclaimAt && (
                    <p className="text-xs text-gray-500 mb-3">
                      The payer may reclaim after {formatDate(invoice.claimableReclaimAt)} if unclaimed.
                    </p>
                  )}
                  {isSeller && (
                    <button
                      type="button"
                      onClick={() => void handleClaim()}
                      disabled={claiming}
                      className="btn btn-primary w-full"
                    >
                      {claiming ? 'Building claim…' : 'Claim funds'}
                    </button>
                  )}
                </div>
              )}

              {invoice.status === 'PAID' && (
                <PaymentReceipt invoice={invoice} userWallet={userWallet} />
              )}

              {(invoice.status === 'PAID' || invoice.status === 'PARTIALLY_REFUNDED') && isSeller && (
                <div className="card">
                  <h3 className="text-lg font-semibold mb-2">Refund payment</h3>
                  <p className="text-sm text-gray-600 mb-4">
                    Send a refund from this seller wallet. Refund reference: <code>{invoice.refundReference}</code>.
                  </p>
                  {refundPayments.length > 1 && (
                    <label className="block text-sm font-medium text-gray-700 mb-3">
                      Payment to refund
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
                    Refund amount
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
                    aria-label="Refund amount"
                  />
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
                        Build, sign, and verify claimable refund
                      </button>
                    </div>
                  )}
                </div>
              )}

              {invoice.status === 'PENDING' && paymentInfo && (
                <div className="card">
                  <h3 className="text-lg font-semibold mb-4 text-center">
                    Payment QR Code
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
                    size={200}
                  />
                  <Link
                    href={`/pay/${invoice.id}`}
                    className="btn btn-primary w-full mt-4"
                  >
                    Go to Payment Page
                  </Link>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
