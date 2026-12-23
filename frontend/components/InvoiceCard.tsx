'use client';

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
import { useMarkUncollectible } from '@/lib/queries/invoice-queries';
import { useWalletAddress } from '@/lib/store';
import { invoiceApi } from '@/lib/api';
import {
  describeEmailDelivery,
  emailErrorMessage,
  shouldFallBackToMailto,
  type EmailDeliverySummary,
} from '@/lib/emailDelivery';

interface Invoice {
  id: string;
  amount: number;
  assetCode: string;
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
      toast.success('Invoice link copied');
    }
  };

  const handleDownloadPDF = async () => {
    try {
      await openInvoicePDF(
        { ...invoice, sellerPublicKey: invoice.sellerPublicKey ?? '' },
        { sellerPublicKey: publicKey },
      );
      toast.success('Payment proof downloaded');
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
      toast.success('Invoice marked uncollectible');
      setConfirmUncollectible(false);
      onUpdated?.();
    } catch {
      toast.error('Could not mark invoice uncollectible');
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
        {canMarkUncollectible && (
          <button
            onClick={handleRequestUncollectible}
            className="btn btn-outline flex-1 text-sm"
            aria-label="Mark invoice uncollectible"
          >
            Uncollectible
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
              Mark invoice uncollectible?
            </h2>
            <p className="text-sm text-gray-600 mb-5">
              The payer will see this status. Confirm only if this invoice will not be collected.
            </p>
            <div className="flex justify-end gap-3">
              <button
                type="button"
                className="btn btn-outline"
                onClick={handleCancelUncollectible}
                disabled={markingUncollectible}
                aria-label="Cancel marking invoice uncollectible"
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleConfirmUncollectible}
                disabled={markingUncollectible}
                aria-label="Confirm marking invoice uncollectible"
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
          View
        </Link>
        {invoice.status === 'PENDING' && (
          <button
            onClick={handleCopyLink}
            className="btn btn-secondary flex items-center justify-center gap-2 px-3"
            aria-label="Copy invoice link"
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
            Download Proof
          </button>
        )}
        {invoice.status === 'PAID' && invoice.customerEmail && (
          <button
            onClick={handleEmailShare}
            disabled={emailing}
            className="btn btn-outline flex items-center justify-center gap-2 px-3"
            title="Email Proof"
            aria-label="Email payment proof"
          >
            <Mail className="w-4 h-4" aria-hidden="true" />
          </button>
        )}
        {invoice.status === 'PENDING' && isSeller && invoice.customerEmail && (
          <button
            onClick={handleEmailShare}
            disabled={emailing}
            className="btn btn-outline flex items-center justify-center gap-2 px-3"
            title="Email invoice"
            aria-label="Email invoice to customer"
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

