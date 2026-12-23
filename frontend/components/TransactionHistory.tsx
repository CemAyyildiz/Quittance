'use client';

import { t } from '@/lib/i18n/format';

import { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  ArrowDownLeft,
  ExternalLink,
  Loader2,
  RefreshCw,
  Download,
  FileText,
  FileSpreadsheet,
  AlertCircle,
  Inbox,
} from 'lucide-react';
import { format } from 'date-fns';
import { relativeTime } from '@/lib/relativeTime';
import { formatAddress } from '@/lib/utils';
import { downloadCSV, downloadPDF, downloadJSON } from '@/lib/export';
import { toast } from 'sonner';
import { networkBadgeModel } from '@/lib/networkBadgeModel';
import { getPublicConfig } from '@/lib/config';
import AssetLogo from './AssetLogo';
import { useTransactionHistory } from '@/lib/useTransactionHistory';
import { useI18n } from '@/lib/i18n/I18nProvider';
import type { Transaction } from '@/lib/transactionHistory';

export type { Transaction };

interface TransactionHistoryProps {
  publicKey: string;
  limit?: number;
}

/**
 * Map the configured Stellar network to the segment used by stellar.expert URLs.
 * Uses the shared networkBadgeModel so casing/whitespace/null all resolve the
 * same way as the network badge in the app chrome. Unknown values fall back to
 * "public" to mirror how `networkBadgeModel` treats them.
 */
const explorerNetworkSegment = (): 'testnet' | 'public' =>
  networkBadgeModel(getPublicConfig().network) === 'TESTNET'
    ? 'testnet'
    : 'public';

export default function TransactionHistory({
  publicKey,
  limit = 20,
}: TransactionHistoryProps) {
  const { t } = useI18n();
  const {
    rows: transactions, loading, loadingMore, error, hasMore, loadMore, refresh,
  } = useTransactionHistory(publicKey, limit);
  const [filter, setFilter] = useState<'all' | 'sent' | 'received'>('all');
  const [assetFilter, setAssetFilter] = useState<string>('all');
  const [showExportMenu, setShowExportMenu] = useState(false);
  const loadTransactions = refresh;

  // Close export menu when clicking outside
  useEffect(() => {
    const handleClickOutside = () => {
      if (showExportMenu) setShowExportMenu(false);
    };
    if (showExportMenu) document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, [showExportMenu]);

  const assetCodes = useMemo(
    () => [...new Set(transactions.map((tx) => tx.assetCode))].sort(),
    [transactions],
  );

  // Direction/asset filters cover loaded rows only (Horizon's payments
  // endpoint cannot filter by direction); the UI says so explicitly.
  const filteredTransactions = transactions.filter((tx) => {
    if (filter !== 'all' && tx.type !== filter) return false;
    if (assetFilter !== 'all' && tx.assetCode !== assetFilter) return false;
    return true;
  });

  const openExplorer = (hash: string) => {
    const network = explorerNetworkSegment();
    window.open(
      `https://stellar.expert/explorer/${network}/tx/${hash}`,
      '_blank',
    );
  };

  const handleExportCSV = () => {
    try {
      downloadCSV(filteredTransactions);
      toast.success(t('history.exported', { format: 'CSV', count: filteredTransactions.length }));
      setShowExportMenu(false);
    } catch (error) {
      toast.error(t('ui.failed.to.export.csv.cf87a4'));
    }
  };

  const handleExportPDF = () => {
    try {
      downloadPDF(filteredTransactions, publicKey);
      setShowExportMenu(false);
    } catch (error) {
      toast.error(t('ui.failed.to.download.pdf.3a7ad2'));
    }
  };

  const handleExportJSON = () => {
    try {
      downloadJSON(filteredTransactions);
      toast.success(t('history.exported', { format: 'JSON', count: filteredTransactions.length }));
      setShowExportMenu(false);
    } catch (error) {
      toast.error(t('ui.failed.to.export.json.b220db'));
    }
  };

  // ---- States: loading, error, list --------------------------------------

  if (loading) {
    return (
      <div className="card">
        <div
          className="flex flex-col items-center justify-center py-12 gap-3"
          role="status"
          aria-live="polite"
          data-testid="tx-history-loading"
        >
          <Loader2 className="w-8 h-8 animate-spin text-stellar-600" />
          <p className="text-sm font-medium text-gray-700">
            {t('history.loading')}
          </p>
          <p className="text-xs text-gray-500">
            {t('ui.this.may.take.a.moment.on.first.load.67849e')}
          </p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="card">
        <div
          className="flex flex-col items-center justify-center py-10 gap-4 text-center"
          role="alert"
          data-testid="tx-history-error"
        >
          <div className="w-12 h-12 rounded-full bg-red-100 flex items-center justify-center">
            <AlertCircle className="w-6 h-6 text-red-600" />
          </div>
          <div>
            <h3 className="text-lg font-semibold text-gray-900 mb-1">
              {t('ui.unable.to.load.transactions.d50099')}
            </h3>
            <p className="text-sm text-gray-600 max-w-md mx-auto">{error}</p>
          </div>
          <button
            onClick={loadTransactions}
            className="btn btn-primary flex items-center gap-2"
            type="button"
          >
            <RefreshCw className="w-4 h-4" aria-hidden="true" />
            <span>{t('ui.try.again.042c86')}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="flex items-center justify-between mb-6">
        <h2 className="text-xl font-bold text-gray-900">{t('history.title')}</h2>
        <div className="flex gap-2">
          {/* Filter buttons */}
          <div className="flex gap-2">
            {(['all', 'sent', 'received'] as const).map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                aria-pressed={filter === f}
                className={`px-3 py-1 text-sm rounded-lg transition-colors ${
                  filter === f
                    ? 'bg-stellar-600 text-white'
                    : 'text-gray-600 hover:bg-gray-100'
                }`}
              >
                {f.charAt(0).toUpperCase() + f.slice(1)}
              </button>
            ))}
          </div>

          <label className="sr-only" htmlFor="tx-asset-filter">{t('ui.asset.4426af')}</label>
          <select
            id="tx-asset-filter"
            value={assetFilter}
            onChange={(event) => setAssetFilter(event.target.value)}
            className="px-3 py-1 text-sm rounded-lg bg-gray-100 text-gray-700"
          >
            <option value="all">{t('ui.all.assets.9d7596')}</option>
            {assetCodes.map((code) => (
              <option key={code} value={code}>{code}</option>
            ))}
          </select>
          {/* Export button */}
          {filteredTransactions.length > 0 && (
            <div className="relative">
              <button
                onClick={() => setShowExportMenu(!showExportMenu)}
                className="px-3 py-1 text-sm rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 font-medium flex items-center gap-2 transition-colors"
              >
                <Download className="w-4 h-4" aria-hidden="true" />
                {t('ui.export.f3e4fa')}
              </button>

              {/* Export dropdown menu */}
              {showExportMenu && (
                <div className="absolute end-0 mt-2 w-48 bg-white rounded-lg shadow-lg border border-gray-200 z-10">
                  <div className="py-1">
                    <button
                      onClick={handleExportCSV}
                      className="w-full px-4 py-2 text-start text-sm hover:bg-gray-100 flex items-center gap-3"
                    >
                      <FileSpreadsheet className="w-4 h-4 text-green-600" />
                      <span>{t('ui.export.as.csv.629e4f')}</span>
                    </button>
                    <button
                      onClick={handleExportPDF}
                      className="w-full px-4 py-2 text-start text-sm hover:bg-gray-100 flex items-center gap-3"
                    >
                      <FileText className="w-4 h-4 text-red-600" />
                      <span>{t('ui.export.as.pdf.6eebe3')}</span>
                    </button>
                    <button
                      onClick={handleExportJSON}
                      className="w-full px-4 py-2 text-start text-sm hover:bg-gray-100 flex items-center gap-3"
                    >
                      <FileText className="w-4 h-4 text-blue-600" />
                      <span>{t('ui.export.as.json.491c45')}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <p className="text-xs text-gray-500 mb-4">
        {t('history.filtersLoadedOnly', { loaded: transactions.length, filtered: filteredTransactions.length })}
      </p>
      {filteredTransactions.length === 0 ? (
        <div
          className="text-center py-10 text-gray-500"
          data-testid="tx-history-empty"
        >
          <Inbox className="w-12 h-12 mx-auto mb-3 opacity-50" />
          <p className="text-base font-medium text-gray-700 mb-1">
            {filter !== 'all'
              ? `No ${filter} transactions yet`
              : t('history.empty')}
          </p>
          <p className="text-sm text-gray-500 max-w-md mx-auto">
            {t('ui.payments.you.send.or.receive.on.this.wallet.will.d5499e')}
          </p>
          <button
            onClick={loadTransactions}
            className="mt-4 text-sm text-stellar-600 hover:text-stellar-700 font-medium"
            type="button"
          >
            {t('ui.refresh.56e3ba')}
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          {filteredTransactions.map((tx) => (
            <div
              key={tx.id}
              className="flex items-center justify-between p-4 bg-gray-50 rounded-lg hover:bg-gray-100 transition-colors"
            >
              {/* Left side - Icon and details */}
              <div className="flex items-center gap-4 flex-1">
                {/* Direction icon */}
                <div
                  className={`w-10 h-10 rounded-full flex items-center justify-center ${
                    tx.type === 'received'
                      ? 'bg-green-100 text-green-600'
                      : 'bg-blue-100 text-blue-600'
                  }`}
                >
                  {tx.type === 'received' ? (
                    <ArrowDownLeft className="w-5 h-5" />
                  ) : (
                    <ArrowUpRight className="w-5 h-5" />
                  )}
                </div>

                {/* Transaction details */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="font-semibold text-gray-900">
                      {tx.type === 'received' ? t('history.receivedFrom') : t('history.sentTo')}
                    </span>
                    <span className="text-sm text-gray-600 font-mono">
                      {formatAddress(
                        tx.type === 'received' ? tx.from : tx.to,
                        6,
                      )}
                    </span>
                  </div>
                  <div className="flex items-center gap-3 text-sm text-gray-500">
                    {/* Relative time is primary; the absolute date is
                        available on hover via the title tooltip. */}
                    <span
                      title={format(new Date(tx.createdAt), 'MMM dd, yyyy HH:mm')}
                    >
                      {relativeTime(tx.createdAt)}
                    </span>
                    {tx.memo && (
                      <>
                        <span>•</span>
                        <span className="font-mono text-xs">{tx.memo}</span>
                      </>
                    )}
                    <span>•</span>
                    <span>{t('history.ledger', { ledger: tx.ledger })}</span>
                    {tx.invoiceId && (
                      <>
                        <span>•</span>
                        <a href={`/invoice/${tx.invoiceId}`} className="text-stellar-600 hover:underline font-medium">
                          {t('history.invoiceLink', { number: tx.invoiceNumber || tx.invoiceId })}
                        </a>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Right side - Amount and asset */}
              <div className="flex items-center gap-3">
                <div className="text-end">
                  <div className="flex items-center gap-2">
                    <span
                      className={`text-lg font-bold ${
                        tx.type === 'received' ? 'text-green-600' : 'text-gray-900'
                      }`}
                    >
                      {tx.type === 'received' ? '+' : '-'}
                      {parseFloat(tx.amount).toFixed(2)}
                    </span>
                    <AssetLogo code={tx.assetCode} size={20} showName={false} />
                  </div>
                  <span className="text-xs text-gray-500">{tx.assetCode}</span>
                </div>

                {/* Explorer link */}
                <button
                  onClick={() => openExplorer(tx.hash)}
                  className="p-2 text-gray-400 hover:text-stellar-600 hover:bg-white rounded-lg transition-colors"
                  title={`View on Stellar Explorer (${
                    explorerNetworkSegment() === 'testnet' ? 'Testnet' : 'Public'
                  })`}
                  aria-label={t('ui.view.transaction.on.stellar.explorer.85f75e')}
                >
                  <ExternalLink className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="mt-4 flex items-center justify-center gap-4">
        {hasMore && (
          <button
            onClick={() => void loadMore()}
            disabled={loadingMore}
            className="btn btn-outline text-sm"
            type="button"
          >
            {loadingMore ? t('history.loadingOlder') : t('history.loadMore')}
          </button>
        )}
        {filteredTransactions.length > 0 && (
          <button
            onClick={loadTransactions}
            className="text-sm text-stellar-600 hover:text-stellar-700 font-medium"
            type="button"
          >
            {t('history.refresh')}
          </button>
        )}
      </div>
    </div>
  );
}
