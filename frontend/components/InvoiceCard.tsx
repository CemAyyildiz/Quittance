'use client';

import { t } from '@/lib/i18n/format';

import { useState } from 'react';
import Link from 'next/link';
import { formatDecimalAmount, formatDate, getStatusColor } from '@/lib/utils';
import { useCountdown } from '@/lib/useCountdown';
import { Clock, ExternalLink, Copy, Mail, Download } from 'lucide-react';
import { copyToClipboard } from '@/lib/utils';
import { toast } from 'sonner';
import AssetLogo from './AssetLogo';
import MemoChip from './MemoChip';
import { openInvoicePDF, proofDownloadErrorMessage, shareInvoiceByEmail } from '@/lib/export';
import { invoiceStatusLabel } from '@/lib/invoiceStatusLabel';
import { invoiceApi } from '@/lib/api';
import { useMarkUncollectible } from '@/lib/queries/invoice-queries';
import { checkAssetReadiness, claimClaimableBalance } from '@/lib/stellar';
import { useWalletAddress } from '@/lib/store';
import {
  describeEmailDelivery,
  emailErrorMessage,
  shouldFallBackToMailto,
  type EmailDeliverySummary,
} from '@/lib/emailDelivery';

interface Invoice {
  id: string;
  amount: number | string;
  assetCode: string;
  assetIssuer?: string;
  description?: string;
  customerName?: string;
  customerEmail?: string;
  status: string;
  createdAt: string;
  expiresAt: string;
  memo: string;
  sellerPublicKey?: string;
  sellerName?: string;
  sellerEmail?: string;
  payerPublicKey?: string;
  payerName?: string;
  payerEmail?: string;
  paymentTxHash?: string;
  paidAt?: string;
  /** Set while a claimable balance waits for the seller (#1244). */
  claimableBalanceId?: string;
  /** Seller-only email delivery summary from the API. */
  emailDelivery?: EmailDeliverySummary;
}

interface InvoiceCardProps {
  invoice: Invoice;
  onUpdated?: () => void;
}

export default function InvoiceCard({ invoice, onUpdated }: InvoiceCardProps) {
  const publicKey = useWalletAddress();
  const [confirmUncollectible, setConfirmUncollectible] = useState(false);
  // Optimistic mutation (#1265): the dashboard list/stats update
  // immediately and roll back if the server rejects the change.
  const markUncollectible = useMarkUncollectible();
  const markingUncollectible = markUncollectible.isPending;
  const [emailing, setEmailing] = useState(false);
  const isSeller = Boolean(publicKey) && publicKey === invoice.sellerPublicKey;
  const emailStatus = describeEmailDelivery(invoice.emailDelivery, (iso) => formatDate(iso));
  const statusColor = getStatusColor(invoice.status);
  const paymentUrl = `${window.location.origin}/pay/${invoice.id}`;
  const timeRemaining = useCountdown(invoice.status === 'PENDING' ? invoice.expiresAt : null);

  const handleCopyLink = async () => {
    const success = await copyToClipboard(paymentUrl);
    if (success) {
      toast.success(t('ui.invoice.link.copied.f9e7a0'));
    }
  };

  const handleDownloadPDF = async () => {
    try {
      await openInvoicePDF(
        { ...invoice, sellerPublicKey: invoice.sellerPublicKey ?? '' },
        { sellerPublicKey: publicKey },
      );
      toast.success(t('ui.payment.proof.downloaded'));
    } catch (error) {
      toast.error(proofDownloadErrorMessage(error));
    }
  };

  const openMailto = () => {
    shareInvoiceByEmail({ ...invoice, sellerPublicKey: invoice.sellerPublicKey ?? '' });
  };

  // The owning seller has the server send it (queued, retried, recorded);
  // without SMTP on the server, or for anyone else, the mail client opens.
  const handleEmailShare = async () => {
    if (!isSeller || !publicKey) {
      openMailto();
      return;
    }
    if (emailing) return;
    setEmailing(true);
    try {
      const result = await invoiceApi.sendEmail(invoice.id, {
        sellerPublicKey: publicKey,
        template: invoice.status === 'PAID' ? 'receipt' : 'invoice_issued',
      });
      if (result.data.duplicate) {
        toast.info(result.data.status === 'sent' ? 'This email was already sent' : 'This email is already queued');
      } else {
        toast.success('Email queued');
      }
      onUpdated?.();
    } catch (error) {
      if (shouldFallBackToMailto(error)) {
        openMailto();
      } else {
        toast.error(emailErrorMessage(error));
      }
    } finally {
      setEmailing(false);
    }
  };

  const canMarkUncollectible =
    invoice.status === 'PENDING' && Boolean(publicKey) && publicKey === invoice.sellerPublicKey;

  // A waiting claimable balance is claimed from this card (#1244). The
  // trustline operation is added only when the seller still lacks it.
  const canClaim = invoice.status === 'CLAIMABLE' && isSeller && Boolean(invoice.claimableBalanceId);
  const [claiming, setClaiming] = useState(false);

  const handleClaim = async () => {
    if (!canClaim || claiming || !publicKey || !invoice.claimableBalanceId) return;
    setClaiming(true);
    try {
      const needsTrustline =
        invoice.assetCode !== 'XLM' && Boolean(invoice.assetIssuer) &&
        (await checkAssetReadiness(
          publicKey,
          invoice.assetCode,
          invoice.assetIssuer as string,
          String(invoice.amount),
        )) === 'no-trustline';
      const txHash = await claimClaimableBalance({
        balanceId: invoice.claimableBalanceId,
        assetCode: invoice.assetCode,
        assetIssuer: invoice.assetIssuer,
        amount: String(invoice.amount),
        needsTrustline,
      });
      await invoiceApi.verifyClaimable(invoice.id, txHash);
      toast.success(t('claimable.claimed'));
      onUpdated?.();
    } catch (error: any) {
      toast.error(error?.message ?? t('claimable.failed'));
    } finally {
      setClaiming(false);
    }
  };

  const handleRequestUncollectible = () => {
    // A paid invoice is already settled; the payer-facing status must not change.
    if (invoice.status === 'PAID' || !canMarkUncollectible) return;
    setConfirmUncollectible(true);
  };

  const handleCancelUncollectible = () => {
    if (markingUncollectible) return;
    setConfirmUncollectible(false);
  };

  const handleConfirmUncollectible = async () => {
    if (!publicKey || invoice.status === 'PAID' || !canMarkUncollectible) {
      setConfirmUncollectible(false);
      return;
    }
    try {
      await markUncollectible.mutateAsync({
        id: invoice.id,
        sellerPublicKey: publicKey,
      });
      toast.success(t('ui.invoice.marked.uncollectible.8d46ea'));
      setConfirmUncollectible(false);
      onUpdated?.();
    } catch {
      toast.error(t('ui.could.not.mark.invoice.uncollectible.188deb'));
    }
  };

  return (
    <div className="card hover:shadow-xl group">
      <div className="flex items-start justify-between mb-4">
        <div className="flex-1">
          <div className="flex items-center gap-2 mb-1">
            <AssetLogo code={invoice.assetCode} size={24} showName={false} />
            <h3 className="text-lg font-bold text-gray-900">
              {formatDecimalAmount(invoice.amount)} <span className="text-cyan-600">{invoice.assetCode}</span>
            </h3>
          </div>
          {invoice.customerName && (
            <p className="text-sm text-gray-600">{invoice.customerName}</p>
          )}
        </div>
        <span className={`px-3 py-1 rounded-lg text-xs font-semibold ${statusColor}`}>
          {invoiceStatusLabel(invoice.status)}
        </span>
      </div>

      {invoice.description && (
        <p className="text-sm text-gray-600 mb-4 line-clamp-2">
          {invoice.description}
        </p>
      )}

      <div className="mb-4">
        <MemoChip memo={invoice.memo} />
      </div>

      <div className="space-y-2 mb-4">
        <div className="flex items-center gap-2 text-xs text-gray-500">
          <Clock className="w-4 h-4" aria-hidden="true" />
          <span>Created: {formatDate(invoice.createdAt)}</span>
        </div>
        {invoice.status === 'PENDING' && (
          <div className="flex items-center gap-2 text-xs text-gray-500">
            <Clock className="w-4 h-4" aria-hidden="true" />
            <span>Expires: {timeRemaining}</span>
          </div>
        )}
        {canClaim && (
          <div className="rounded-lg border border-sky-200 bg-sky-50 p-3">
            <p className="text-xs text-sky-900 mb-2">{t('claimable.waiting')}</p>
            <button
              type="button"
              onClick={handleClaim}
              disabled={claiming}
              aria-busy={claiming}
              className="btn btn-primary w-full text-sm"
            >
              {claiming ? t('claimable.claiming') : t('claimable.claim')}
            </button>
          </div>
        )}
        {canMarkUncollectible && (
          <button
            onClick={handleRequestUncollectible}
            className="btn btn-outline flex-1 text-sm"
            aria-label={t('ui.mark.invoice.uncollectible.4b763a')}
          >
            {t('ui.uncollectible.a28be9')}
          </button>
        )}
      </div>

      {confirmUncollectible && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 px-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="uncollectible-title"
        >
          <div className="card w-full max-w-md">
            <h2 id="uncollectible-title" className="text-xl font-bold text-gray-900 mb-3">
              {t('ui.mark.invoice.uncollectible.e0997c')}
            </h2>
            <p className="text-sm text-gray-600 mb-5">
              {t('ui.the.payer.will.see.this.status.confirm.only.if.t.ad2716')}
            </p>
            <div className="flex justify-end gap-3">
              <button
                type="button"
                className="btn btn-outline"
                onClick={handleCancelUncollectible}
                disabled={markingUncollectible}
                aria-label={t('ui.cancel.marking.invoice.uncollectible.e3ee48')}
              >
                {t('ui.cancel.77dfd2')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleConfirmUncollectible}
                disabled={markingUncollectible}
                aria-label={t('ui.confirm.marking.invoice.uncollectible.4457e9')}
              >
                {markingUncollectible ? 'Saving…' : 'Confirm'}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="flex gap-2">
        <Link
          href={`/invoice/${invoice.id}`}
          className="btn btn-outline flex-1 flex items-center justify-center gap-2 text-sm"
        >
          <ExternalLink className="w-4 h-4" aria-hidden="true" />
          {t('ui.view.69bd4e')}
        </Link>
        {invoice.status === 'PENDING' && (
          <button
            onClick={handleCopyLink}
            className="btn btn-secondary flex items-center justify-center gap-2 px-3"
            aria-label={t('ui.copy.invoice.link.43db7e')}
          >
            <Copy className="w-4 h-4" aria-hidden="true" />
          </button>
        )}
        {invoice.status === 'PAID' && (
          <button
            onClick={handleDownloadPDF}
            className="btn btn-primary flex-1 flex items-center justify-center gap-2 text-sm"
          >
            <Download className="w-4 h-4" aria-hidden="true" />
            {t('ui.download.proof.869ab2')}
          </button>
        )}
        {invoice.status === 'PAID' && invoice.customerEmail && (
          <button
            onClick={handleEmailShare}
            disabled={emailing}
            className="btn btn-outline flex items-center justify-center gap-2 px-3"
            title={t('ui.email.proof.adb7f0')}
            aria-label={t('ui.email.payment.proof.f355ee')}
          >
            <Mail className="w-4 h-4" aria-hidden="true" />
          </button>
        )}
        {invoice.status === 'PENDING' && isSeller && invoice.customerEmail && (
          <button
            onClick={handleEmailShare}
            disabled={emailing}
            className="btn btn-outline flex items-center justify-center gap-2 px-3"
            title={t('invoiceCard.emailInvoice')}
            aria-label={t('invoiceCard.emailInvoiceToCustomer')}
          >
            <Mail className="w-4 h-4" aria-hidden="true" />
          </button>
        )}
      </div>
      {isSeller && emailStatus && (
        <p className="mt-2 text-xs text-gray-500" data-testid="email-delivery">
          {emailStatus}
        </p>
      )}
    </div>
  );
}

