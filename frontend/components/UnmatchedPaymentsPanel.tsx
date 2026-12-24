'use client';

import { useCallback, useEffect, useState } from 'react';
import { invoiceApi } from '@/lib/api';
import { useI18n } from '@/lib/i18n/I18nProvider';
import type { MessageKey } from '@/lib/i18n/en';

type Entry = Awaited<ReturnType<typeof invoiceApi.getUnmatchedPayments>>['data']['items'][number];
const reasonMessageKeys: Record<Entry['reason'], MessageKey> = {
  overpaid: 'unmatchedPayments.reason.overpaid',
  'wrong-asset': 'unmatchedPayments.reason.wrong-asset',
  late: 'unmatchedPayments.reason.late',
  'invoice-closed': 'unmatchedPayments.reason.invoice-closed',
  'unknown-memo': 'unmatchedPayments.reason.unknown-memo',
};
const statusMessageKeys: Record<Entry['status'], MessageKey> = {
  open: 'unmatchedPayments.status.open',
  refunded: 'unmatchedPayments.status.refunded',
  dismissed: 'unmatchedPayments.status.dismissed',
  applied: 'unmatchedPayments.status.applied',
};

export default function UnmatchedPaymentsPanel({ invoiceId }: { invoiceId?: string }) {
  const { t } = useI18n();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | undefined>();
  const [openCount, setOpenCount] = useState(0);
  const [refundHashes, setRefundHashes] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const load = useCallback(async () => {
    try {
      const response = await invoiceApi.getUnmatchedPayments(50, offset, invoiceId);
      setEntries(response.data.items);
      setNextOffset(response.data.nextOffset);
      setOpenCount(response.data.openCount);
    } finally {
      setLoading(false);
    }
  }, [invoiceId, offset]);
  useEffect(() => { void load(); }, [load]);

  const dismiss = async (entry: Entry) => {
    const note = notes[entry.id]?.trim();
    if (!note) return;
    setBusyId(entry.id);
    try {
      await invoiceApi.resolveUnmatchedPayment(entry.id, { action: 'dismiss', note });
      await load();
    } finally { setBusyId(null); }
  };
  const refund = async (entry: Entry) => {
    const refundTxHash = refundHashes[entry.id]?.trim();
    if (!refundTxHash) return;
    setBusyId(entry.id);
    try {
      await invoiceApi.resolveUnmatchedPayment(entry.id, { action: 'refund', refundTxHash });
      await load();
    } finally { setBusyId(null); }
  };
  const apply = async (entry: Entry) => {
    setBusyId(entry.id);
    try {
      await invoiceApi.applyUnmatchedPayment(entry.id);
      await load();
    } finally { setBusyId(null); }
  };

  if (loading) return <section aria-label={t('unmatchedPayments.title')} className="card"><p>{t('common.loading')}</p></section>;
  if (!entries.length) return null;
  return (
    <section aria-label={t('unmatchedPayments.title')} className="card mt-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold">{t('unmatchedPayments.title')}</h2>
          <p className="text-sm text-gray-600">{t('unmatchedPayments.description')}</p>
        </div>
        <span aria-label={`${openCount} open unmatched payments`} className="rounded-full bg-amber-100 px-3 py-1 text-sm font-semibold text-amber-900">{openCount}</span>
      </div>
      <ul className="mt-4 divide-y divide-gray-200">
        {entries.map((entry) => (
          <li key={entry.id} className="py-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="font-medium">{entry.amount} {entry.assetCode} · {t(reasonMessageKeys[entry.reason])}</p>
                <p className="text-sm text-gray-600">{t('unmatchedPayments.payer')} {entry.payerPublicKey.slice(0, 8)}… · {t('unmatchedPayments.ledger')} {entry.ledger} · {t(statusMessageKeys[entry.status])}</p>
                {entry.memo && <p className="text-sm text-gray-600">{t('unmatchedPayments.memo')}: {entry.memo}</p>}
                <a className="text-sm text-cyan-700 underline" href={`https://stellar.expert/explorer/${process.env.NEXT_PUBLIC_STELLAR_NETWORK?.toLowerCase() === 'public' ? 'public' : 'testnet'}/tx/${entry.txHash}`} target="_blank" rel="noreferrer">{t('unmatchedPayments.explorer')}</a>
              </div>
              {entry.status === 'open' && <div className="grid min-w-64 gap-2">
                {entry.reason === 'late' && entry.invoiceId && <button type="button" disabled={busyId === entry.id} onClick={() => void apply(entry)} className="btn btn-primary">{t('unmatchedPayments.apply')}</button>}
                <label className="text-sm">{t('unmatchedPayments.refundHash')}
                  <input value={refundHashes[entry.id] ?? ''} onChange={(event) => setRefundHashes((current) => ({ ...current, [entry.id]: event.target.value }))} className="mt-1 w-full rounded border p-2" placeholder={t('unmatchedPayments.hashPlaceholder')} />
                </label>
                <button type="button" disabled={busyId === entry.id || !refundHashes[entry.id]} onClick={() => void refund(entry)} className="btn btn-outline">{t('unmatchedPayments.verifyRefund')}</button>
                <label className="text-sm">{t('unmatchedPayments.dismissNote')}
                  <input value={notes[entry.id] ?? ''} onChange={(event) => setNotes((current) => ({ ...current, [entry.id]: event.target.value }))} className="mt-1 w-full rounded border p-2" placeholder={t('unmatchedPayments.dismissPlaceholder')} />
                </label>
                <button type="button" disabled={busyId === entry.id || !notes[entry.id]?.trim()} onClick={() => void dismiss(entry)} className="btn btn-outline">{t('unmatchedPayments.dismiss')}</button>
              </div>}
            </div>
          </li>
        ))}
      </ul>
      <div className="mt-4 flex justify-between gap-3">
        <button type="button" className="btn btn-outline" disabled={offset === 0 || busyId !== null} onClick={() => setOffset(Math.max(0, offset - 50))}>{t('common.previous')}</button>
        <button type="button" className="btn btn-outline" disabled={nextOffset === undefined || busyId !== null} onClick={() => setOffset(nextOffset!)}>{t('common.next')}</button>
      </div>
    </section>
  );
}
