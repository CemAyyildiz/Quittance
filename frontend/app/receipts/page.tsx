'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertCircle, Download, FileText, Receipt } from 'lucide-react';
import { toast } from 'sonner';
import WalletConnect from '@/components/WalletConnect';
import UserProfile from '@/components/UserProfile';
import NetworkBadge from '@/components/NetworkBadge';
import LoadingSpinner from '@/components/LoadingSpinner';
import { useWalletStore } from '@/lib/store';
import { payerApi } from '@/lib/api';
import { signInWallet } from '@/lib/auth';
import { openInvoicePDF } from '@/lib/export';
import { invoiceStatusLabel } from '@/lib/invoiceStatusLabel';
import { assetDisplayName } from '@/lib/assetDisplayName';

const PAGE_SIZE = 20;

interface PayerReceipt {
  id: string;
  status: string;
  amount: number;
  assetCode: string;
  assetIssuer?: string;
  sellerName?: string;
  sellerPublicKey: string;
  payerContribution?: string;
  remainingAmount?: string;
  receivedAmount?: string;
  paymentTxHash?: string;
  ledger?: number;
  paidAt?: string;
  proofDigest?: string;
  refundTxHash?: string;
  refundedAt?: string;
  payerPublicKey?: string;
  memo: string;
  createdAt: string;
  expiresAt: string;
}

export default function ReceiptsPage() {
  const { publicKey, connected } = useWalletStore();
  const [receipts, setReceipts] = useState<PayerReceipt[]>([]);
  const [loading, setLoading] = useState(true);
  const [signingIn, setSigningIn] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const loadReceipts = useCallback(async () => {
    if (!publicKey) return;
    try {
      setLoading(true);
      setLoadError(false);
      const result = await payerApi.list(publicKey, { limit: PAGE_SIZE, offset });
      setReceipts(result.data ?? []);
      setTotal(result.pagination?.total ?? result.data?.length ?? 0);
    } catch {
      setLoadError(true);
      toast.error('Failed to load receipts');
    } finally {
      setLoading(false);
    }
  }, [offset, publicKey]);

  const authenticate = useCallback(async () => {
    if (!publicKey) return;
    try {
      setSigningIn(true);
      setLoadError(false);
      await signInWallet(publicKey);
      setSignedIn(true);
    } catch {
      setSignedIn(false);
      setLoadError(true);
      setLoading(false);
    } finally {
      setSigningIn(false);
    }
  }, [publicKey]);

  useEffect(() => {
    if (!connected || !publicKey) {
      setReceipts([]);
      setSignedIn(false);
      setLoading(false);
      setLoadError(false);
      setTotal(0);
      return;
    }
    void authenticate();
  }, [authenticate, connected, publicKey]);

  useEffect(() => {
    if (!signedIn || !publicKey) return;
    void loadReceipts();
  }, [loadReceipts, publicKey, signedIn]);

  const handleDownload = async (receipt: PayerReceipt) => {
    if (receipt.status !== 'PAID' && receipt.status !== 'REFUNDED') return;
    try {
      setDownloadingId(receipt.id);
      await openInvoicePDF({
        ...receipt,
        status: 'PAID',
      });
    } catch {
      toast.error('Failed to download proof');
    } finally {
      setDownloadingId(null);
    }
  };

  const pageStart = total === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(offset + receipts.length, total);
  const canPrev = offset > 0;
  const canNext = offset + PAGE_SIZE < total;

  return (
    <div className="min-h-screen bg-logo-pattern relative">
      <div className="accent-blob accent-blob-1"></div>
      <div className="accent-blob accent-blob-2"></div>
      <header className="fixed top-0 left-0 right-0 z-50 premium-header border-b border-gray-200">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <Link href="/" className="font-display text-xl tracking-tight text-[var(--ink)] hover:opacity-80 transition-opacity">
              Quittance
            </Link>
            <NetworkBadge />
          </div>
          <div className="flex items-center gap-3">
            {!connected ? (
              <WalletConnect />
            ) : (
              <UserProfile
                userWallet={publicKey}
                onDisconnect={() => {
                  window.location.reload();
                }}
              />
            )}
          </div>
        </div>
      </header>

      <div className="pt-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-8 relative z-10">
          <div className="mb-6">
            <h1 className="text-2xl sm:text-3xl font-bold text-gray-900">Your receipts</h1>
            <p className="mt-2 text-sm sm:text-base text-gray-600">
              Invoices paid by the connected wallet, including partial contributions.
            </p>
          </div>

          {!connected || !publicKey ? (
            <div className="card text-center py-16 max-w-lg mx-auto" data-testid="receipts-signed-out">
              <Receipt className="w-16 h-16 text-gray-400 mx-auto mb-4" />
              <h2 className="text-2xl font-bold text-gray-900 mb-2">Connect your wallet</h2>
              <p className="text-gray-600 mb-6">
                Sign in with the paying wallet to see invoices you have paid.
              </p>
              <div className="flex justify-center">
                <WalletConnect />
              </div>
            </div>
          ) : signingIn || (loading && !signedIn) ? (
            <div className="card text-center py-16" data-testid="receipts-loading">
              <LoadingSpinner />
              <p className="mt-4 text-gray-600">Signing in with your wallet…</p>
            </div>
          ) : !signedIn ? (
            <div className="card text-center py-16 max-w-lg mx-auto" data-testid="receipts-signed-out">
              <Receipt className="w-16 h-16 text-gray-400 mx-auto mb-4" />
              <h2 className="text-2xl font-bold text-gray-900 mb-2">Sign in required</h2>
              <p className="text-gray-600 mb-6">
                Prove control of this wallet to load receipts for invoices you paid.
              </p>
              <button type="button" className="btn btn-primary" onClick={() => void authenticate()}>
                Sign in
              </button>
            </div>
          ) : loading ? (
            <div className="card text-center py-16" data-testid="receipts-loading">
              <LoadingSpinner />
              <p className="mt-4 text-gray-600">Loading receipts…</p>
            </div>
          ) : loadError ? (
            <div className="card text-center py-16 max-w-lg mx-auto" data-testid="receipts-error">
              <AlertCircle className="w-16 h-16 text-rose-400 mx-auto mb-4" />
              <h2 className="text-2xl font-bold text-gray-900 mb-2">Could not load receipts</h2>
              <p className="text-gray-600 mb-6">Try again in a moment.</p>
              <button type="button" className="btn btn-primary" onClick={() => void loadReceipts()}>
                Retry
              </button>
            </div>
          ) : receipts.length === 0 ? (
            <div className="card text-center py-16 max-w-lg mx-auto" data-testid="receipts-empty">
              <FileText className="w-16 h-16 text-gray-400 mx-auto mb-4" />
              <h2 className="text-2xl font-bold text-gray-900 mb-2">No receipts yet</h2>
              <p className="text-gray-600">
                Invoices you pay with this wallet will appear here.
              </p>
            </div>
          ) : (
            <div className="space-y-4" data-testid="receipts-list">
              {receipts.map((receipt) => {
                const sellerLabel = receipt.sellerName?.trim() || receipt.sellerPublicKey;
                const contribution = receipt.payerContribution ?? String(receipt.amount);
                const remaining = receipt.remainingAmount ?? '0';
                const isPartial =
                  receipt.status === 'PENDING' && Number(remaining) > 0;
                const canDownload = receipt.status === 'PAID' || receipt.status === 'REFUNDED';

                return (
                  <article
                    key={receipt.id}
                    className="card p-4 sm:p-6 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between"
                  >
                    <div className="min-w-0 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-lg font-semibold text-gray-900 truncate">
                          {sellerLabel}
                        </h2>
                        <span className="inline-flex rounded-full border border-gray-200 px-2 py-0.5 text-xs font-medium text-gray-700">
                          {invoiceStatusLabel(receipt.status)}
                        </span>
                      </div>
                      <p className="text-sm text-gray-600">
                        {receipt.amount} {assetDisplayName(receipt.assetCode)}
                      </p>
                      {isPartial && (
                        <p className="text-sm text-gray-700">
                          You paid {contribution} {receipt.assetCode}. Remaining balance:{' '}
                          {remaining} {receipt.assetCode}.
                        </p>
                      )}
                      {receipt.status === 'REFUNDED' && (
                        <p className="text-sm text-gray-700 break-all">
                          Refund {receipt.refundTxHash || 'recorded'}
                          {receipt.refundedAt
                            ? ` on ${new Date(receipt.refundedAt).toISOString()}`
                            : ''}
                        </p>
                      )}
                      {receipt.proofDigest && (
                        <p className="text-xs font-mono text-gray-500 break-all">
                          Proof {receipt.proofDigest}
                        </p>
                      )}
                    </div>
                    {canDownload && (
                      <button
                        type="button"
                        className="btn btn-primary inline-flex items-center justify-center gap-2 w-full sm:w-auto"
                        onClick={() => void handleDownload(receipt)}
                        disabled={downloadingId === receipt.id}
                      >
                        <Download className="w-4 h-4" aria-hidden="true" />
                        {downloadingId === receipt.id ? 'Preparing…' : 'Download Proof'}
                      </button>
                    )}
                  </article>
                );
              })}

              {total > PAGE_SIZE && (
                <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-2">
                  <p className="text-sm text-gray-600">
                    Showing {pageStart}–{pageEnd} of {total}
                  </p>
                  <div className="flex gap-2 w-full sm:w-auto">
                    <button
                      type="button"
                      className="btn flex-1 sm:flex-none"
                      disabled={!canPrev}
                      onClick={() => setOffset((value) => Math.max(0, value - PAGE_SIZE))}
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      className="btn flex-1 sm:flex-none"
                      disabled={!canNext}
                      onClick={() => setOffset((value) => value + PAGE_SIZE)}
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
