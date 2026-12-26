'use client';

import { t } from '@/lib/i18n/format';

import { useCallback, useEffect, useRef, useState } from 'react';
import { importInvoiceBackup, invoiceApi, sellerEventsUrl } from '@/lib/api';
import { submitBatchAnchorTransaction } from '@/lib/anchor';
import { useInvoiceEvents } from '@/lib/useInvoiceEvents';
import InvoiceCard from '@/components/InvoiceCard';
import InvoiceBackupExport from '@/components/InvoiceBackupExport';
import BatchInvoiceUpload from '@/components/BatchInvoiceUpload';
import WalletConnect from '@/components/WalletConnect';
import UserProfile from '@/components/UserProfile';
import TransactionHistory from '@/components/TransactionHistory';
import { useWalletAddress, useWalletStatus } from '@/lib/store';
import { useQueryClient } from '@/lib/queries/client';
import {
  invalidateSellerInvoiceQueries,
  useInvoiceList,
  useInvoiceStats,
} from '@/lib/queries/invoice-queries';
import type { Invoice } from '@/lib/queries/types';
import { useSellerSession } from '@/lib/seller-session';
import { roleAllows, useSellerDelegation } from '@/lib/seller-delegation';
import SellerSignIn from '@/components/SellerSignIn';
import UnmatchedPaymentsPanel from '@/components/UnmatchedPaymentsPanel';
import NetworkBadge from '@/components/NetworkBadge';
import Link from 'next/link';
import {
  AlertCircle,
  Plus,
  TrendingUp,
  DollarSign,
  FileText,
  Download,
  RefreshCw,
  BellRing,
} from 'lucide-react';
import { toast } from 'sonner';
import { downloadAllInvoicesCSV, downloadPaidInvoiceCSV } from '@/lib/export';
import { invoiceStatusLabel } from '@/lib/invoiceStatusLabel';
import { getInvoiceReminder } from '@/lib/mailtoProof';

const PAGE_SIZE = 50;
const STATUS_FILTERS = ['all', 'pending', 'claimable', 'paid', 'expired', 'cancelled', 'uncollectible'];

const ROLE_LABELS = {
  owner: 'delegation.role.owner',
  manager: 'delegation.role.manager',
  operator: 'delegation.role.operator',
  viewer: 'delegation.role.viewer',
} as const;

export default function DashboardPage() {
  const publicKey = useWalletAddress();
  const walletStatus = useWalletStatus();
  const connected = walletStatus === 'connected' && publicKey !== null;
  const walletChecking = walletStatus === 'unknown' || walletStatus === 'connecting';
  // Seller routes need a signed-in wallet session (the backend rejects
  // them without one); a rejected session is cleared and this turns false.
  const { signedIn, signingIn, signInFailed, signIn } = useSellerSession(
    connected ? publicKey : null,
  );
  const queryClient = useQueryClient();
  // A delegate can act for a seller that granted it a role (issue #1209);
  // `seller` is the account whose invoices are shown.
  const delegation = useSellerDelegation(connected ? publicKey : null, signedIn);
  const seller = delegation.actingFor ?? publicKey;
  const canManage = roleAllows(delegation.role, 'manager');
  const [exporting, setExporting] = useState<'paid' | 'all' | 'json' | null>(null);
  const [includeCustomerEmailInCsv, setIncludeCustomerEmailInCsv] = useState(false);
  const [importing, setImporting] = useState(false);
  const filterKey = connected && publicKey ? `quittance:dashboard:status:${publicKey}` : null;
  const [selection, setSelection] = useState<{ key: string | null; status: string }>({
    key: null, status: 'all',
  });
  const filter = selection.key === filterKey ? selection.status : 'all';

  useEffect(() => {
    let status = 'all';
    try {
      const value = filterKey && localStorage.getItem(filterKey);
      if (value && STATUS_FILTERS.includes(value)) status = value;
    } catch {
      // Storage may be unavailable in private browsing.
    }
    setSelection({ key: filterKey, status });
  }, [filterKey]);

  function setFilter(status: string) {
    setSelection({ key: filterKey, status });
    try {
      if (filterKey) localStorage.setItem(filterKey, status);
    } catch {
      // Keep filtering in memory when storage is disabled.
    }
  }
  const [assetCode, setAssetCode] = useState('');
  const [createdFrom, setCreatedFrom] = useState('');
  const [createdTo, setCreatedTo] = useState('');
  const [searchInput, setSearchInput] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [viewMode, setViewMode] = useState<'invoices' | 'transactions'>('invoices');
  const importInput = useRef<HTMLInputElement>(null);
  const [cursorStack, setCursorStack] = useState<Array<string | undefined>>([undefined]);
  const [pageIndex, setPageIndex] = useState(0);
  const [paymentOrigin, setPaymentOrigin] = useState('');
  const [batchSelection, setBatchSelection] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchRoot, setBatchRoot] = useState<string | null>(null);

  useEffect(() => {
    setPaymentOrigin(window.location.origin);
  }, []);

  useEffect(() => {
    setIncludeCustomerEmailInCsv(false);
  }, [publicKey]);

  // A new seller, filter or search always starts from the first page.
  // The query key carries seller + filters + cursor, so switching
  // accounts or filters can never render the previous key's invoices,
  // and returning to a viewed page renders instantly from cache and
  // revalidates in the background (#1265).
  useEffect(() => {
    setCursorStack([undefined]);
    setPageIndex(0);
  }, [seller, filter, assetCode, createdFrom, createdTo, searchQuery]);

  const listQuery = useInvoiceList(
    seller,
    {
      status: filter === 'all' ? undefined : filter.toUpperCase(),
      assetCode: assetCode || undefined,
      createdFrom: createdFrom || undefined,
      createdTo: createdTo || undefined,
      limit: PAGE_SIZE,
      cursor: cursorStack[pageIndex],
      search: searchQuery || undefined,
    },
    // Seller routes need the signed-in session; live changes arrive
    // over the seller event stream below (with its slow-poll fallback).
    { enabled: connected && signedIn },
  );
  const statsQuery = useInvoiceStats(seller, {
    enabled: connected && signedIn,
  });

  const invoices = listQuery.data?.invoices ?? [];
  const stats = statsQuery.data ?? null;
  const loading = listQuery.isLoading;
  const loadError = listQuery.isError && !listQuery.data;
  const nextCursor = listQuery.data?.nextCursor;

  useEffect(() => {
    if (listQuery.error && !listQuery.data) {
      toast.error(t('ui.failed.to.load.data.220884'));
    }
  }, [listQuery.error, listQuery.data]);

  // Live updates for every invoice of this seller. A change invalidates
  // the cached list/stats once, coalescing bursts such as an expiry
  // sweep; slow polling is used only while the stream cannot be opened.
  // Cached cards stay mounted during the refetch, so a confirmation
  // dialog is not torn down before the seller can answer it.
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleRefresh = useCallback(() => {
    if (!seller || refreshTimer.current) return;
    const sellerPublicKey = seller;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      void invalidateSellerInvoiceQueries(queryClient, sellerPublicKey);
    }, 250);
  }, [seller, queryClient]);
  useEffect(
    () => () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = null;
    },
    [],
  );

  // The seller stream follows the session account only; acting for another
  // seller falls back to polling.
  useInvoiceEvents({
    url: signedIn && !delegation.actingFor ? sellerEventsUrl(publicKey) : null,
    enabled: connected && Boolean(publicKey) && signedIn,
    // Also on (re)connect: anything that changed while disconnected is caught.
    onSnapshot: scheduleRefresh,
    onEvent: scheduleRefresh,
    poll: scheduleRefresh,
  });

  // Filter and search the invoices on the current page
  useEffect(() => {
    const trimmed = searchInput.trim();
    const timer = setTimeout(() => {
      setSearchQuery(trimmed.length >= 2 ? trimmed : '');
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const handleNextPage = () => {
    if (!nextCursor) return;
    const nextIndex = pageIndex + 1;
    setCursorStack((prev) => {
      const stack = [...prev];
      stack[nextIndex] = nextCursor;
      return stack;
    });
    setPageIndex(nextIndex);
  };

  const handlePreviousPage = () => {
    if (pageIndex === 0) return;
    const previousIndex = pageIndex - 1;
    setPageIndex(previousIndex);
  };

  const loadInvoicesForExport = async (status?: string) => {
    if (!seller) return [];

    const exported: Invoice[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    do {
      const result = await invoiceApi.getAll({
        status,
        limit: PAGE_SIZE,
        sellerPublicKey: seller,
        cursor,
      });

      if (!Array.isArray(result.data)) {
        throw new Error('Invoice export returned an invalid page');
      }

      exported.push(
        ...result.data.filter((invoice) => invoice?.sellerPublicKey === seller),
      );

      cursor = result.pagination?.nextCursor;
      if (cursor && seenCursors.has(cursor)) {
        throw new Error('Invoice export pagination did not advance');
      }
      if (cursor) seenCursors.add(cursor);
    } while (cursor);

    return exported;
  };

  const handleExportCSV = async (type: 'paid' | 'all') => {
    if (!seller || exporting !== null) return;

    const includeCustomerEmail = includeCustomerEmailInCsv;
    setExporting(type);
    try {
      const status = type === 'paid' ? 'PAID' : undefined;
      const exported = await loadInvoicesForExport(status);
      const downloadOptions = { sellerPublicKey: seller, includeCustomerEmail };

      if (type === 'paid') {
        const paid = exported.filter((invoice) => invoice.status === 'PAID');
        downloadPaidInvoiceCSV(paid, downloadOptions);
        toast.success(`Exported ${paid.length} paid invoices to CSV`);
      } else {
        downloadAllInvoicesCSV(exported, downloadOptions);
        toast.success(`Exported ${exported.length} invoices to CSV`);
      }
    } catch (error) {
      console.error('Invoice CSV export failed:', error);
      toast.error(t('ui.failed.to.export.invoices.9c6e56'));
    } finally {
      setExporting(null);
      setIncludeCustomerEmailInCsv(false);
    }
  };

  // Search and status filtering happen on the server, so the page's rows are
  // already the filtered set.
  const isBatchEligible = (invoice: any) =>
    invoice?.status === 'PAID' && !invoice.anchoringTxHash && !invoice.batchAnchor;
  const eligibleBatchInvoices = invoices.filter(isBatchEligible);

  function toggleBatchSelection(invoiceId: string) {
    setBatchSelection((current) =>
      current.includes(invoiceId)
        ? current.filter((id) => id !== invoiceId)
        : [...current, invoiceId],
    );
  }

  async function handleBatchAnchor() {
    if (!publicKey || batchSelection.length === 0 || batchBusy) return;
    setBatchBusy(true);
    setBatchRoot(null);
    try {
      const prepared = await invoiceApi.prepareBatchAnchor(batchSelection, publicKey);
      const { root, leafCount, contractId } = prepared.data;
      if (!contractId) throw new Error('Receipt anchoring contract is not configured');
      setBatchRoot(root);
      const txHash = await submitBatchAnchorTransaction(contractId, root, leafCount);
      const recorded = await invoiceApi.anchorBatch({
        invoiceIds: batchSelection,
        txHash,
        sellerPublicKey: publicKey,
      });
      // The API answers success:false while the transaction is not final yet.
      if (!recorded.success) {
        throw new Error(`${recorded.error} (retry in ${recorded.retryAfterSeconds}s)`);
      }
      toast.success(`Anchored ${batchSelection.length} invoices under one Merkle root`);
      setBatchSelection([]);
      await invalidateSellerInvoiceQueries(queryClient, publicKey);
    } catch (error: any) {
      // A rejected wallet prompt or failed transaction leaves invoices unanchored.
      toast.error(error?.response?.data?.error || error?.message || 'Batch anchoring failed');
    } finally {
      setBatchBusy(false);
    }
  }

  const filteredInvoices = invoices;

  const hasActiveFilters =
    filter !== 'all' ||
    assetCode !== '' ||
    createdFrom !== '' ||
    createdTo !== '' ||
    searchQuery.trim() !== '';

  const clearFilters = () => {
    setFilter('all');
    setAssetCode('');
    setCreatedFrom('');
    setCreatedTo('');
    setSearchInput('');
    setSearchQuery('');
  };

  const handleExportJSON = async () => {
    if (!seller) return;
    setExporting('json');
    try {
      const backup: Invoice[] = [];
      let cursor: string | undefined;
      do {
        const result = await invoiceApi.getAll({ sellerPublicKey: seller, limit: 100, cursor });
        backup.push(...result.data);
        cursor = result.pagination?.nextCursor;
      } while (cursor);
      const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `quittance-invoices-${seller.slice(0, 8)}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      toast.success(`Backed up ${backup.length} invoices`);
    } catch {
      toast.error(t('ui.failed.to.export.invoice.backup.6b9e2a'));
    } finally {
      setExporting(null);
    }
  };

  const handleImportJSON = async (file?: File) => {
    if (!file || !seller || !canManage) return;
    setImporting(true);
    try {
      const backup = JSON.parse(await file.text());
      const result = await importInvoiceBackup(seller, backup);
      const skipped = result.data.skippedIds.length;
      toast.success(`Imported ${result.data.imported} invoices; skipped ${skipped} existing IDs`);
      setCursorStack([undefined]);
      setPageIndex(0);
      await invalidateSellerInvoiceQueries(queryClient, seller);
    } catch (error: any) {
      toast.error(error?.response?.data?.error || 'Invalid invoice backup');
    } finally {
      if (importInput.current) importInput.current.value = '';
      setImporting(false);
    }
  };

  return (
    <div className="min-h-screen bg-logo-pattern relative">
      <div className="accent-blob accent-blob-1"></div>
      <div className="accent-blob accent-blob-2"></div>
      <header className="fixed top-0 start-0 end-0 z-50 premium-header border-b border-gray-200">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <Link href="/" className="font-display text-xl tracking-tight text-[var(--ink)] hover:opacity-80 transition-opacity">
              {t('ui.quittance.4488b8')}
            </Link>
            <NetworkBadge />
          </div>
          <div className="flex items-center gap-3">
            {!connected ? (
              <WalletConnect />
            ) : (
              <UserProfile userWallet={publicKey} />
            )}
            <Link
              href="/recurring"
              className="btn btn-outline hidden sm:inline-flex items-center gap-2"
            >
              {t('recurring.nav')}
            </Link>
            {!delegation.actingFor && (
              <Link
                href="/"
                className="btn btn-primary flex items-center gap-2"
                aria-label={t('ui.new.invoice.878bae')}
              >
                <Plus className="w-5 h-5" aria-hidden="true" />
                <span className="hidden sm:inline">{t('ui.new.invoice.878bae')}</span>
              </Link>
            )}
          </div>
        </div>
      </header>

      <div className="pt-20">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-8 relative z-10">
        {walletChecking ? (
          <div className="card text-center py-16 max-w-lg mx-auto" role="status" aria-busy="true">
            <FileText className="w-16 h-16 text-gray-400 mx-auto mb-4" />
            <h2 className="text-2xl font-bold text-gray-900 mb-2">Checking wallet…</h2>
            <p className="text-gray-600 mb-6">
              Reading your Freighter account before showing any invoices.
            </p>
          </div>
        ) : !connected || !publicKey ? (
          <div className="card text-center py-16 max-w-lg mx-auto">
            <FileText className="w-16 h-16 text-gray-400 mx-auto mb-4" />
            <h2 className="text-2xl font-bold text-gray-900 mb-2">{t('ui.connect.your.wallet.3fc6ec')}</h2>
            <p className="text-gray-600 mb-6">
              {t('ui.dashboard.shows.only.invoices.for.your.connected.fc0373')}
            </p>
            <div className="flex justify-center">
              <WalletConnect />
            </div>
          </div>
        ) : !signedIn ? (
          <SellerSignIn
            onSignIn={() => void signIn()}
            signingIn={signingIn}
            failed={signInFailed}
          />
        ) : (
          <>
        {delegation.memberships.length > 1 && (
          <div className="card mb-6">
            <label htmlFor="acting-for" className="label">{t('delegation.actingFor')}</label>
            <select
              id="acting-for"
              className="input w-full"
              value={delegation.actingFor ?? ''}
              onChange={(event) => delegation.choose(event.target.value || null)}
            >
              <option value="">{t('delegation.ownAccount')}</option>
              {delegation.memberships
                .filter((row) => row.sellerAccount !== publicKey)
                .map((row) => (
                  <option key={row.sellerAccount} value={row.sellerAccount}>
                    {t('delegation.option', {
                      account: `${row.sellerAccount.slice(0, 6)}…${row.sellerAccount.slice(-4)}`,
                      role: t(ROLE_LABELS[row.role]),
                    })}
                  </option>
                ))}
            </select>
          </div>
        )}
        {connected && publicKey && (
          <div className="bg-white rounded-lg border border-gray-200 mb-6 p-2 flex gap-2">
            <button
              onClick={() => setViewMode('invoices')}
              aria-pressed={viewMode === 'invoices'}
              className={`flex-1 px-4 py-2 rounded-lg font-semibold transition-colors ${
                viewMode === 'invoices'
                  ? 'bg-cyan-500 text-white'
                  : 'text-gray-600 hover:bg-gray-100'
              }`}
            >
              {t('ui.invoices.35f8f3')}
            </button>
            <button
              onClick={() => setViewMode('transactions')}
              aria-pressed={viewMode === 'transactions'}
              className={`flex-1 px-4 py-2 rounded-lg font-semibold transition-colors ${
                viewMode === 'transactions'
                  ? 'bg-cyan-500 text-white'
                  : 'text-gray-600 hover:bg-gray-100'
              }`}
            >
              {t('ui.transactions.1e3281')}
            </button>
          </div>
        )}

        <UnmatchedPaymentsPanel />

        {connected && publicKey && viewMode === 'transactions' && (
          <div className="space-y-6">
            <TransactionHistory publicKey={publicKey} limit={50} />
          </div>
        )}

        {viewMode === 'invoices' && (
          <>
            {stats && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6 mb-8">
            <div className="card">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 bg-blue-100 rounded-lg flex items-center justify-center">
                  <FileText className="w-6 h-6 text-blue-600" />
                </div>
                <div>
                  <p className="text-sm text-gray-600">{t('ui.total.invoices.af62f0')}</p>
                  <p className="text-2xl font-bold text-gray-900">
                    {stats.total_invoices || 0}
                  </p>
                </div>
              </div>
            </div>

            <div className="card">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 bg-green-100 rounded-lg flex items-center justify-center">
                  <TrendingUp className="w-6 h-6 text-green-600" />
                </div>
                <div>
                  <p className="text-sm text-gray-600">{t('ui.paid.dc9d45')}</p>
                  <p className="text-2xl font-bold text-gray-900">
                    {stats.paid_invoices || 0}
                  </p>
                </div>
              </div>
            </div>

            <div className="card">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 bg-yellow-100 rounded-lg flex items-center justify-center">
                  <FileText className="w-6 h-6 text-yellow-600" />
                </div>
                <div>
                  <p className="text-sm text-gray-600">{t('ui.pending.96f608')}</p>
                  <p className="text-2xl font-bold text-gray-900">
                    {stats.pending_invoices || 0}
                  </p>
                </div>
              </div>
            </div>

            <div className="card">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 bg-cyan-100 rounded-lg flex items-center justify-center">
                  <DollarSign className="w-6 h-6 text-cyan-600" />
                </div>
                <div>
                  <p className="text-sm text-gray-600">{t('ui.revenue.35cf82')}</p>
                  <p className="text-2xl font-bold text-gray-900">
                    {Number(stats.total_revenue || 0).toFixed(2)}
                  </p>
                  <p className="text-xs text-gray-500">{stats.asset_code || 'XLM'}</p>
                </div>
              </div>
            </div>
          </div>
            )}

            <InvoiceBackupExport key={seller} sellerPublicKey={seller!} />

            <BatchInvoiceUpload
              key={`batch-${publicKey}`}
              sellerPublicKey={publicKey!}
              onCreated={() => { if (seller) void invalidateSellerInvoiceQueries(queryClient, seller); }}
            />

            <div className="flex gap-3 mb-4">
              <div className="card flex-1 mb-0">
                <label htmlFor="invoice-search" className="label">{t('ui.search.invoices.0e6f44')}</label>
                <input
                  id="invoice-search"
                  type="text"
                  placeholder={t('ui.search.invoices.6ff16b')}
                  aria-label={t('ui.search.invoices.0e6f44')}
                  className="input w-full"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                />
                {searchInput.trim().length === 1 && (
                  <p className="text-xs text-gray-500 mt-1">
                    {t('ui.type.at.least.2.characters.to.search.10e629')}
                  </p>
                )}
              </div>
              <label className="flex items-center gap-2 text-sm whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={includeCustomerEmailInCsv}
                  onChange={(event) => setIncludeCustomerEmailInCsv(event.target.checked)}
                  disabled={exporting !== null}
                />
                {t('dashboard.includeCustomerEmailsCsv')}
              </label>
              <button
                type="button"
                onClick={() => void handleExportCSV('paid')}
                disabled={exporting !== null}
                className="btn btn-primary flex items-center gap-2 whitespace-nowrap"
                title={t('ui.export.paid.invoices.5b858d')}
                aria-label={t('ui.export.paid.csv.6aca69')}
              >
                <Download className="w-5 h-5" aria-hidden="true" />
                <span className="hidden sm:inline">{exporting === 'paid' ? 'Exporting…' : 'Export Paid CSV'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleExportCSV('all')}
                disabled={exporting !== null}
                className="btn btn-outline flex items-center gap-2 whitespace-nowrap"
                title={t('ui.export.all.invoices.ff5a5d')}
                aria-label={t('ui.export.all.csv.5ee32a')}
              >
                <Download className="w-5 h-5" aria-hidden="true" />
                <span className="hidden sm:inline">{exporting === 'all' ? 'Exporting…' : 'Export All CSV'}</span>
              </button>
              <button
                type="button"
                onClick={handleExportJSON}
                disabled={exporting !== null}
                className="btn btn-primary whitespace-nowrap"
              >
                {exporting === 'json' ? 'Exporting...' : 'Back up JSON'}
              </button>
              {canManage && (
                <>
                  <input
                    ref={importInput}
                    type="file"
                    accept=".json,application/json"
                    aria-label={t('ui.import.invoice.json.backup.1a8eea')}
                    disabled={importing}
                    onChange={(event) => handleImportJSON(event.target.files?.[0])}
                    className="sr-only"
                  />
                  <button
                    type="button"
                    onClick={() => importInput.current?.click()}
                    disabled={importing}
                    className="btn btn-primary whitespace-nowrap"
                  >
                    {importing ? 'Importing...' : 'Import JSON'}
                  </button>
                </>
              )}
            </div>

            <div className="bg-white rounded-lg border border-gray-200 mb-6 p-2 flex gap-2 flex-wrap">
              {STATUS_FILTERS.map((status) => (
                <button
                  key={status}
                  onClick={() => setFilter(status)}
                  aria-pressed={filter === status}
                  className={`px-4 py-2 rounded-lg font-semibold transition-colors ${
                    filter === status
                      ? 'bg-cyan-500 text-white'
                      : 'text-gray-600 hover:bg-gray-100'
                  }`}
                >
                  {status === 'all' ? 'All' : invoiceStatusLabel(status)}
                </button>
              ))}
            </div>

            <div className="card mb-6 grid grid-cols-1 gap-4 sm:grid-cols-4">
              <label className="text-sm font-medium text-gray-700">
                {t('ui.asset.code.1a5357')}
                <input
                  type="text"
                  value={assetCode}
                  onChange={(event) => setAssetCode(event.target.value.trim().toUpperCase())}
                  placeholder={t('ui.any.asset.bc9d46')}
                  aria-label={t('ui.filter.by.asset.code.5dffc4')}
                  className="input mt-1 w-full"
                />
              </label>
              <label className="text-sm font-medium text-gray-700">
                {t('ui.created.from.utc.50b514')}
                <input
                  type="date"
                  value={createdFrom}
                  onChange={(event) => setCreatedFrom(event.target.value)}
                  aria-label={t('ui.created.from.utc.50b514')}
                  className="input mt-1 w-full"
                />
              </label>
              <label className="text-sm font-medium text-gray-700">
                {t('ui.created.to.utc.c6517e')}
                <input
                  type="date"
                  value={createdTo}
                  onChange={(event) => setCreatedTo(event.target.value)}
                  aria-label={t('ui.created.to.utc.c6517e')}
                  className="input mt-1 w-full"
                />
              </label>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="btn btn-outline self-end"
                >
                  {t('ui.clear.filters.412226')}
                </button>
              )}
            </div>

            {loading ? (
              <div className="card py-10" role="status" aria-live="polite" aria-busy="true">
                <div className="text-center mb-8">
                  <h3 className="text-xl font-semibold text-gray-900 mb-2">
                    {t('ui.loading.invoices.41b5e9')}
                  </h3>
                  <p className="text-gray-600">
                    {t('ui.fetching.invoices.for.your.connected.wallet.bb97b0')}
                  </p>
                </div>
                <div
                  className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 animate-pulse"
                  aria-hidden="true"
                >
                  {[0, 1, 2].map((item) => (
                    <div
                      key={item}
                      className="rounded-lg border border-gray-200 p-5 space-y-4"
                    >
                      <div className="flex items-center justify-between gap-4">
                        <div className="h-6 w-28 rounded bg-gray-200" />
                        <div className="h-6 w-20 rounded-full bg-gray-200" />
                      </div>
                      <div className="h-4 w-full rounded bg-gray-200" />
                      <div className="h-4 w-2/3 rounded bg-gray-200" />
                      <div className="h-10 w-full rounded bg-gray-200" />
                    </div>
                  ))}
                </div>
              </div>
            ) : loadError ? (
              <div className="card text-center py-12" role="alert">
                <AlertCircle className="w-16 h-16 text-red-500 mx-auto mb-4" />
                <h3 className="text-xl font-semibold text-gray-900 mb-2">
                  {t('ui.we.couldn.t.load.your.invoices.14c9d5')}
                </h3>
                <p className="text-gray-600 mb-6">
                  {t('ui.check.your.connection.and.try.again.your.invoice.a727d1')}
                </p>
                <button
                  type="button"
                  onClick={() => { void listQuery.refetch(); void statsQuery.refetch(); }}
                  className="btn btn-primary inline-flex items-center gap-2"
                >
                  <RefreshCw className="w-5 h-5" aria-hidden="true" />
                  {t('ui.try.again.042c86')}
                </button>
              </div>
            ) : invoices.length === 0 ? (
              <div className="card text-center py-12">
                <FileText className="w-16 h-16 text-gray-400 mx-auto mb-4" />
                <h3 className="text-xl font-semibold text-gray-700 mb-2">
                  {hasActiveFilters ? 'No matching invoices' : 'No invoices yet'}
                </h3>
                <p className="text-gray-600 mb-6">
                  {hasActiveFilters
                    ? 'Try adjusting or clearing your filters.'
                    : 'Create your first invoice to start tracking payments.'}
                </p>
                {!hasActiveFilters && (
                  <Link href="/" className="btn btn-primary inline-flex items-center gap-2">
                    <Plus className="w-5 h-5" aria-hidden="true" />
                    {t('ui.create.invoice.a0567c')}
                  </Link>
                )}
              </div>
            ) : (
              <>
                {searchQuery && (
                  <div className="mb-4 text-sm text-gray-600">
                    Found {invoices.length} invoice{invoices.length !== 1 ? 's' : ''} for “{searchQuery}”
                  </div>
                )}
                {eligibleBatchInvoices.length > 0 && (
                  <div className="card mb-4 flex flex-wrap items-center gap-3" role="region" aria-label={t('dashboard.batchAnchoring')}>
                    <span className="text-sm text-gray-700">
                      {t('dashboard.batchSelection', {
                        selected: batchSelection.length,
                        eligible: eligibleBatchInvoices.length,
                      })}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleBatchAnchor()}
                      disabled={batchBusy || batchSelection.length === 0}
                      className="btn btn-primary"
                    >
                      {batchBusy ? t('dashboard.anchoringBatch') : t('dashboard.anchorSelectedBatch')}
                    </button>
                    {batchRoot && (
                      <code className="text-xs text-gray-600 break-all" title={batchRoot}>
                        {t('dashboard.batchRoot', {
                          root: `${batchRoot.slice(0, 16)}…${batchRoot.slice(-8)}`,
                        })}
                      </code>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                  {invoices.map((invoice) => {
                    const reminder = getInvoiceReminder(
                      invoice,
                      paymentOrigin ? `${paymentOrigin}/pay/${invoice.id}` : '',
                    );

                    return (
                      <div key={invoice.id} className="space-y-2">
                        {isBatchEligible(invoice) && (
                          <label className="flex items-center gap-2 text-sm text-gray-700">
                            <input
                              type="checkbox"
                              checked={batchSelection.includes(invoice.id)}
                              onChange={() => toggleBatchSelection(invoice.id)}
                              disabled={batchBusy}
                              aria-label={`Include invoice ${invoice.id} in a batch anchor`}
                            />
                            {t('dashboard.includeInBatch')}
                          </label>
                        )}
                        {reminder.dueSoon && (
                          <div
                            className="flex items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950"
                            role="status"
                          >
                            <span className="inline-flex items-center gap-2 font-medium">
                              <BellRing className="h-4 w-4" aria-hidden="true" />
                              {t('ui.expires.within.24.hours.b55f5b')}
                            </span>
                            {reminder.mailto && (
                              <a
                                href={reminder.mailto}
                                className="font-semibold underline underline-offset-2"
                                aria-label={`Remind ${invoice.customerEmail} about invoice ${invoice.id}`}
                              >
                                {t('ui.remind.a9a83f')}
                              </a>
                            )}
                          </div>
                        )}
                        <InvoiceCard
                          invoice={invoice}
                          onUpdated={() => { if (seller) void invalidateSellerInvoiceQueries(queryClient, seller); }}
                        />
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            <div className="flex items-center justify-between gap-3 mt-6">
              <button
                type="button"
                onClick={handlePreviousPage}
                disabled={pageIndex === 0 || loading}
                className="btn inline-flex items-center gap-2"
                aria-label={t('ui.previous.page.81f547')}
              >
                {t('ui.previous.50f942')}
              </button>
              <span className="text-sm text-gray-600" aria-live="polite">
                Page {pageIndex + 1}
              </span>
              <button
                type="button"
                onClick={handleNextPage}
                disabled={!nextCursor || loading}
                className="btn btn-primary inline-flex items-center gap-2"
                aria-label={t('ui.next.page.4bfc19')}
              >
                {t('ui.next.bc9819')}
              </button>
            </div>
          </>
        )}
          </>
        )}
      </div>

      </div>
    </div>
  );
}
