'use client';

import { t } from '@/lib/i18n/format';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { getPathPaymentSpend } from '@/lib/stellar';
import { formatAmount } from '@/lib/utils';
import { amountToStroops, formatStroops } from '@/lib/formatStroops';

function displayAmount(value: unknown): string {
  const stroops = amountToStroops(value as string | number | undefined);
  return stroops ? formatStroops(stroops) : formatAmount((value as number | string) ?? 0, 7);
}
import { formatUtc } from '@/lib/formatUtc';
import { explorerTxUrl } from '@/lib/explorerUrl';
import { Check, Download, ExternalLink, FileText, Mail, ShieldCheck } from 'lucide-react';
import AssetLogo from './AssetLogo';
import {
  openInvoicePDF,
  proofDownloadErrorMessage,
  proofPdfCustomerEmail,
  shareInvoiceByEmail,
} from '@/lib/export';
import { toast } from 'sonner';
import CopyButton from './CopyButton';

interface PaymentReceiptProps {
  invoice: any;
  showPrivateContacts?: boolean;
  showProofActions?: boolean;
  userWallet?: string | null;
}

export default function PaymentReceipt({
  invoice,
  showPrivateContacts = true,
  showProofActions = true,
  userWallet,
}: PaymentReceiptProps) {
  const paymentHash = invoice.paymentTxHash;
  const [spend, setSpend] = useState<Awaited<ReturnType<typeof getPathPaymentSpend>>>(null);
  const [includeEmail, setIncludeEmail] = useState(false);
  useEffect(() => {
    setSpend(null);
    if (invoice.status !== 'PAID' || typeof paymentHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(paymentHash)) return;
    const controller = new AbortController();
    void getPathPaymentSpend(paymentHash, controller.signal).then(result => {
      if (!controller.signal.aborted) setSpend(result);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [invoice.status, paymentHash]);
  if (invoice.status !== 'PAID' || typeof paymentHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(paymentHash)) {
    return null;
  }

  const isSellerWallet =
    typeof userWallet === 'string' &&
    userWallet.toLowerCase() === String(invoice.sellerPublicKey ?? '').toLowerCase();

  const customerEmail = proofPdfCustomerEmail(invoice.customerEmail);
  const canOptInCustomerEmail =
    showPrivateContacts && showProofActions && Boolean(customerEmail);

  const handleDownloadPDF = async () => {
    if (!isSellerWallet) return;
    try {
      await openInvoicePDF(invoice as any, {
        sellerPublicKey: invoice.sellerPublicKey,
        includeCustomerEmail: canOptInCustomerEmail && includeEmail,
      });
      toast.success(t('ui.payment.proof.downloaded'));
    } catch (error) {
      toast.error(proofDownloadErrorMessage(error));
    }
  };

  const handleEmailProof = () => {
    if (!isSellerWallet || !showPrivateContacts) return;
    if (!invoice.customerEmail) {
      toast.error(t('ui.no.client.email.on.this.invoice.e50b41'));
      return;
    }
    shareInvoiceByEmail(invoice as any);
  };

  const handleDownload = () => {
    if (!isSellerWallet) return;
    const receiptText = `
═══════════════════════════════════════
          PAYMENT RECEIPT
═══════════════════════════════════════

Invoice ID: ${invoice.id}
Status: ${invoice.status}
Payment Date (UTC): ${formatUtc(invoice.paidAt)}

───────────────────────────────────────
PAYMENT DETAILS
───────────────────────────────────────

Amount Received: ${displayAmount(invoice.amount)} ${invoice.assetCode}
${spend ? `Payer spent: ${spend.amount} ${spend.code}` : ''}
${invoice.description ? `Description: ${invoice.description}` : ''}
${invoice.customerName ? `Customer: ${invoice.customerName}` : ''}
${showPrivateContacts && invoice.customerEmail ? `Email: ${invoice.customerEmail}` : ''}

───────────────────────────────────────
TRANSACTION DETAILS
───────────────────────────────────────

Transaction Hash:
${invoice.paymentTxHash}

From (Payer):
${invoice.payerPublicKey || 'N/A'}

To (Recipient):
${invoice.sellerPublicKey}

Memo: ${invoice.memo}
${invoice.receiptDigest?.hex ? `
Receipt Digest (${invoice.receiptDigest.scheme}):
${invoice.receiptDigest.hex}
` : ''}
───────────────────────────────────────
Powered by Quittance
Stellar Blockchain Payment System
═══════════════════════════════════════
    `.trim();

    const blob = new Blob([receiptText], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `receipt-${invoice.id}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="card print:shadow-none" id="payment-receipt">
      <div className="text-center mb-6 border-b pb-6">
        <div className="inline-flex items-center justify-center w-16 h-16 bg-green-100 rounded-full mb-4">
          <Check aria-hidden="true" className="w-10 h-10 text-green-600" />
        </div>
        <h2 className="text-3xl font-bold text-gray-900 mb-2">{t('ui.payment.receipt.abeb72')}</h2>
        <p className="text-green-600 font-semibold text-lg">{t('ui.payment.confirmed.3a9f4c')}</p>
      </div>

      <div className="space-y-4 mb-6">
        <div className="bg-gradient-to-br from-green-50 to-green-100 border-2 border-green-200 rounded-xl p-6 text-center">
          <p className="text-sm text-gray-600 mb-3">{t('ui.amount.paid.a2dc17')}</p>
          <div className="flex items-center justify-center gap-3">
            <AssetLogo code={invoice.assetCode} size={36} showName={false} priority={true} />
            <div>
              <p className="text-4xl font-bold text-green-700">
                {displayAmount(invoice.amount)}
              </p>
              <p className="text-lg font-semibold text-green-600 mt-1">
                {invoice.assetCode}
              </p>
            </div>
          </div>
        </div>

        {spend && <p className="text-sm break-all">{t('ui.payer.spent.f7a0b6')} <b>{spend.amount} {spend.code}</b>
          {spend.issuer && <span className="block text-gray-600">Issuer {spend.issuer}</span>}
        </p>}

        {invoice.description && (
          <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
            <p className="text-xs text-gray-600 mb-1">{t('ui.payment.for.c8dd5a')}</p>
            <p className="text-gray-800 font-medium">{invoice.description}</p>
          </div>
        )}

        <div className="grid grid-cols-2 gap-4">
          <div className="bg-gray-50 rounded-lg p-4">
            <p className="text-xs text-gray-600 mb-1">{t('ui.invoice.id.ffa6d7')}</p>
            <p className="text-sm font-mono text-gray-900 break-all">{invoice.id}</p>
          </div>

          <div className="bg-gray-50 rounded-lg p-4">
            <p className="text-xs text-gray-600 mb-1">{t('ui.payment.date.utc.8ae0fe')}</p>
            <p className="text-sm text-gray-900">{formatUtc(invoice.paidAt)}</p>
          </div>
        </div>

        {invoice.sellerName && (
          <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 text-center">
            <p className="text-sm text-blue-600 font-semibold">{t('ui.paid.to.91219d')}</p>
            <p className="text-lg font-bold text-blue-800">{invoice.sellerName}</p>
            {showPrivateContacts && invoice.sellerEmail && (
              <p className="text-sm text-blue-600">{invoice.sellerEmail}</p>
            )}
          </div>
        )}

        {showPrivateContacts && (invoice.payerName || invoice.payerEmail) && (
          <div className="bg-green-50 border border-green-200 rounded-lg p-4 text-center">
            <p className="text-sm text-green-600 font-semibold">{t('ui.paid.by.70c115')}</p>
            {invoice.payerName && (
              <p className="text-lg font-bold text-green-800">{invoice.payerName}</p>
            )}
            {invoice.payerEmail && (
              <p className="text-sm text-green-600">{invoice.payerEmail}</p>
            )}
          </div>
        )}
      </div>

      <div className="border-t pt-6 mb-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-4">{t('ui.transaction.details.ef1f89')}</h3>
        
        <div className="space-y-3">
          <div className="bg-gray-50 rounded-lg p-4">
            <div className="flex items-center justify-between gap-2 mb-1">
              <p className="text-xs text-gray-600">{t('ui.transaction.hash.753436')}</p>
              <CopyButton
                text={paymentHash}
                label="Copy hash"
                copiedLabel="Hash copied"
                className="text-cyan-700 print:hidden"
              />
            </div>
            <p className="text-xs font-mono text-gray-900 break-all select-all">{paymentHash}</p>
          </div>

          {invoice.payerPublicKey && (
            <div className="bg-gray-50 rounded-lg p-4">
              <p className="text-xs text-gray-600 mb-1">{t('ui.from.payer.address.8989a0')}</p>
              <p className="text-xs font-mono text-gray-900 break-all">{invoice.payerPublicKey}</p>
            </div>
          )}

          <div className="bg-gray-50 rounded-lg p-4">
            <p className="text-xs text-gray-600 mb-1">{t('ui.to.recipient.address.75a782')}</p>
            <p className="text-xs font-mono text-gray-900 break-all">{invoice.sellerPublicKey}</p>
          </div>

          <div className="bg-gray-50 rounded-lg p-4">
            <p className="text-xs text-gray-600 mb-1">{t('ui.memo.1fd79b')}</p>
            <p className="text-sm font-mono text-gray-900">{invoice.memo}</p>
          </div>

          {invoice.receiptDigest?.hex && (
            <div className="bg-gray-50 rounded-lg p-4">
              <div className="flex items-center justify-between gap-2 mb-1">
                <p className="text-xs text-gray-600">
                  Receipt Digest ({invoice.receiptDigest.scheme})
                </p>
                <CopyButton
                  text={invoice.receiptDigest.hex}
                  label="Copy digest"
                  copiedLabel="Digest copied"
                  className="text-cyan-700 print:hidden"
                />
              </div>
              <p className="text-xs font-mono text-gray-900 break-all select-all">
                {invoice.receiptDigest.hex}
              </p>
            </div>
          )}
        </div>
      </div>

      <div className="border-t pt-6 space-y-3 print:hidden">
        {canOptInCustomerEmail && (
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox"
              name="includeCustomerEmail"
              checked={includeEmail}
              onChange={(event) => setIncludeEmail(event.target.checked)}
              disabled={!isSellerWallet}
            />
            {t('receipt.includeCustomerEmailPdf')}
          </label>
        )}

        {showProofActions && invoice.status === 'PAID' && (
          <button
            onClick={handleDownloadPDF}
            disabled={!isSellerWallet}
            className="btn btn-primary w-full flex items-center justify-center gap-2"
          >
            <FileText aria-hidden="true" className="w-5 h-5" />
            {t('ui.download.proof.869ab2')}
          </button>
        )}

        {!isSellerWallet && (
          <p role="status" className="text-sm text-gray-600">
            {userWallet
              ? 'This proof belongs to another wallet. Connect the seller wallet with Freighter to download it.'
              : 'Connect the seller wallet with Freighter to download the proof. Install Freighter if it is not available.'}
          </p>
        )}

        {showPrivateContacts && showProofActions && invoice.status === 'PAID' && invoice.customerEmail && (
          <button
            onClick={handleEmailProof}
            disabled={!isSellerWallet}
            className="btn btn-secondary w-full flex items-center justify-center gap-2"
          >
            <Mail aria-hidden="true" className="w-5 h-5" />
            {t('ui.email.proof.adb7f0')}
          </button>
        )}

        <Link
          href={`/verify/${encodeURIComponent(invoice.id)}`}
          className="btn btn-outline w-full flex items-center justify-center gap-2"
        >
          <ShieldCheck aria-hidden="true" className="w-5 h-5" />
          {t('verify.link.receipt')}
        </Link>

        <a
          href={explorerTxUrl(invoice.paymentTxHash)}
          target="_blank"
          rel="noopener noreferrer"
          className="btn btn-outline w-full flex items-center justify-center gap-2"
        >
          <ExternalLink aria-hidden="true" className="w-5 h-5" />
          {t('ui.view.on.stellar.explorer.9eac5f')}
        </a>

        {showProofActions && (
          <button
            onClick={handleDownload}
            disabled={!isSellerWallet}
            className="btn btn-outline w-full flex items-center justify-center gap-2 text-sm"
          >
            <Download aria-hidden="true" className="w-4 h-4" />
            {t('ui.download.txt.receipt.2f9454')}
          </button>
        )}
      </div>

      <div className="text-center mt-6 pt-6 border-t">
        <p className="text-xs text-gray-500">
          {t('ui.this.receipt.confirms.payment.on.the.stellar.blo.f09d21')}
        </p>
        <p className="text-xs text-gray-400 mt-1">
          {t('ui.powered.by.quittance.fd9b76')}
        </p>
      </div>
    </div>
  );
}

