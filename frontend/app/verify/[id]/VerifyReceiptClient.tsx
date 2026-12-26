'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  CloudOff,
  ExternalLink,
  FileJson,
  Info,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Upload,
  XCircle,
} from 'lucide-react';
import { invoiceApi, restoreArchivedAnchor } from '@/lib/api';
import { explorerTxUrl } from '@/lib/explorerUrl';
import { isSellerSessionError, readSellerSession, subscribeSellerSession } from '@/lib/seller-session';
import { t } from '@/lib/i18n/format';
import type { MessageKey } from '@/lib/i18n/en';
import CopyButton from '@/components/CopyButton';
import NetworkBadge from '@/components/NetworkBadge';
import { getConfiguredNetworkName } from '@/lib/receiptDigest';
import {
  MAX_PROOF_JSON_BYTES,
  parseProofJson,
  sanitizePublicReceipt,
  verifyReceipt,
  type HorizonCheckField,
  type MismatchField,
  type ProofJsonError,
  type ReceiptVerificationReport,
  type VerificationOutcome,
} from '@/lib/verifyReceipt';

interface VerifyReceiptClientProps {
  invoiceId: string;
}

type PageState =
  | { kind: 'loading' }
  | { kind: 'not_found' }
  | { kind: 'api_unavailable' }
  | { kind: 'report'; report: ReceiptVerificationReport };

const MISMATCH_KEYS: Record<MismatchField, MessageKey> = {
  network: 'verify.mismatch.network',
  transaction: 'verify.mismatch.transaction',
  success: 'verify.mismatch.success',
  destination: 'verify.mismatch.destination',
  payer: 'verify.mismatch.payer',
  asset: 'verify.mismatch.asset',
  amount: 'verify.mismatch.amount',
  memo: 'verify.mismatch.memo',
  ledger: 'verify.mismatch.ledger',
  digest: 'verify.mismatch.digest',
  anchorTransaction: 'verify.mismatch.anchorTransaction',
  anchorDigest: 'verify.mismatch.anchorDigest',
  anchorInvoice: 'verify.mismatch.anchorInvoice',
};

const CHECK_KEYS: Record<HorizonCheckField, MessageKey> = {
  success: 'verify.check.success',
  destination: 'verify.check.destination',
  payer: 'verify.check.payer',
  asset: 'verify.check.asset',
  amount: 'verify.check.amount',
  memo: 'verify.check.memo',
  ledger: 'verify.check.ledger',
};

const JSON_ERROR_KEYS: Record<ProofJsonError | 'readFailed', MessageKey> = {
  tooLarge: 'verify.json.error.tooLarge',
  empty: 'verify.json.error.empty',
  invalidJson: 'verify.json.error.invalidJson',
  notObject: 'verify.json.error.notObject',
  missingFields: 'verify.json.error.missingFields',
  invalidTxHash: 'verify.json.error.invalidTxHash',
  invalidAmount: 'verify.json.error.invalidAmount',
  readFailed: 'verify.json.error.readFailed',
};

const OUTCOMES: Record<
  VerificationOutcome,
  { label: MessageKey; summary: MessageKey; containerClass: string; badgeClass: string; Icon: typeof Info }
> = {
  verified_and_anchored: {
    label: 'verify.outcome.anchored.label',
    summary: 'verify.outcome.anchored.summary',
    containerClass: 'border-emerald-300 bg-emerald-50 text-emerald-950',
    badgeClass: 'bg-emerald-100 text-emerald-900 border-emerald-300',
    Icon: ShieldCheck,
  },
  verified_not_anchored: {
    label: 'verify.outcome.notAnchored.label',
    summary: 'verify.outcome.notAnchored.summary',
    containerClass: 'border-teal-300 bg-teal-50 text-teal-950',
    badgeClass: 'bg-teal-100 text-teal-900 border-teal-300',
    Icon: CheckCircle2,
  },
  mismatch: {
    label: 'verify.outcome.mismatch.label',
    summary: 'verify.outcome.mismatch.summary',
    containerClass: 'border-red-300 bg-red-50 text-red-950',
    badgeClass: 'bg-red-100 text-red-900 border-red-300',
    Icon: ShieldAlert,
  },
  unavailable: {
    label: 'verify.outcome.unavailable.label',
    summary: 'verify.outcome.unavailable.summary',
    containerClass: 'border-amber-300 bg-amber-50 text-amber-950',
    badgeClass: 'bg-amber-100 text-amber-900 border-amber-300',
    Icon: CloudOff,
  },
  not_paid: {
    label: 'verify.outcome.notPaid.label',
    summary: 'verify.outcome.notPaid.summary',
    containerClass: 'border-slate-300 bg-slate-50 text-slate-900',
    badgeClass: 'bg-slate-100 text-slate-800 border-slate-300',
    Icon: Info,
  },
};

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: number; response?: { status?: number; data?: { code?: string } } };
  return (
    err.response?.status === 404 ||
    err.status === 404 ||
    err.response?.data?.code === 'INVOICE_NOT_FOUND'
  );
}

function shown(value: string | null | undefined): string {
  return value ? value : t('verify.value.none');
}

function checkValue(field: HorizonCheckField, value: string): string {
  if (field === 'success') return t(value === 'true' ? 'verify.value.successful' : 'verify.value.failed');
  return shown(value);
}

function DigestField({ label, value, wide = false }: { label: MessageKey; value: string; wide?: boolean }) {
  return (
    <div className={`bg-gray-50 rounded-md p-3${wide ? ' sm:col-span-2' : ''}`}>
      <dt className="text-xs text-gray-500 uppercase">{t(label)}</dt>
      <dd className="font-mono text-xs text-gray-900 break-all mt-0.5">{value}</dd>
    </div>
  );
}

function Notice({
  Icon,
  tone,
  children,
  testId,
}: {
  Icon: typeof Info;
  tone: 'amber' | 'slate' | 'gray';
  children: ReactNode;
  testId?: string;
}) {
  const tones = {
    amber: 'text-amber-900 bg-amber-50 border-amber-200',
    slate: 'text-slate-800 bg-slate-50 border-slate-200',
    gray: 'text-gray-700 bg-gray-50 border-gray-200',
  };
  return (
    <div
      className={`flex items-start gap-2.5 text-sm border rounded-md p-3 ${tones[tone]}`}
      data-testid={testId}
    >
      <Icon className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
      <div>{children}</div>
    </div>
  );
}

function AnchorSection({
  report,
  onRestoreComplete,
}: {
  report: ReceiptVerificationReport;
  onRestoreComplete?: () => void;
}) {
  const { anchor } = report;
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const sellerPublicKey = report.receipt.sellerPublicKey;
  const hasOwnerSession = useSyncExternalStore(
    subscribeSellerSession,
    () => Boolean(sellerPublicKey && readSellerSession(sellerPublicKey)),
    () => false,
  );
  if (!anchor) return null;

  const handleRestore = async () => {
    const id = report.receipt.id;
    if (!id || restoring) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      await restoreArchivedAnchor(id);
      onRestoreComplete?.();
    } catch (error: any) {
      const status = error?.response?.status ?? error?.status;
      setRestoreError(
        status === 429
          ? t('verify.anchor.archived.rateLimited')
          : isSellerSessionError(error)
            ? t('verify.anchor.archived.sessionExpired')
            : error?.response?.data?.error || t('verify.anchor.archived.restoreFailed'),
      );
    } finally {
      setRestoring(false);
    }
  };

  return (
    <section className="card space-y-3">
      <div className="border-b pb-3">
        <h3 className="text-lg font-semibold text-gray-900">{t('verify.anchor.title')}</h3>
        <p className="text-xs text-gray-600">{t('verify.anchor.subtitle')}</p>
      </div>

      {anchor.status === 'anchored' && (
        <div className="space-y-2 text-sm">
          {anchor.digest === report.computedDigest ? (
            <p className="flex items-center gap-2 font-medium text-emerald-800">
              <ShieldCheck className="w-5 h-5 text-emerald-600 shrink-0" aria-hidden="true" />
              {t('verify.anchor.matches')}
            </p>
          ) : (
            <p className="flex items-center gap-2 font-medium text-red-800">
              <XCircle className="w-5 h-5 text-red-600 shrink-0" aria-hidden="true" />
              {t('verify.anchor.differs')}
            </p>
          )}
          <dl className="grid grid-cols-1 gap-2">
            <div className="bg-gray-50 border border-gray-200 rounded-md p-3">
              <dt className="text-xs uppercase text-gray-500 mb-1">{t('verify.anchor.digestLabel')}</dt>
              <dd className="font-mono text-xs break-all text-gray-900" data-testid="anchored-digest">
                {anchor.digest}
              </dd>
            </div>
            <div className="bg-gray-50 border border-gray-200 rounded-md p-3">
              <dt className="text-xs uppercase text-gray-500 mb-1">{t('verify.anchor.contractLabel')}</dt>
              <dd className="font-mono text-xs break-all text-gray-900">{anchor.contractId}</dd>
            </div>
          </dl>
        </div>
      )}

      {anchor.status === 'not_anchored' && (
        <Notice Icon={Info} tone="gray">
          <p>{t('verify.anchor.none')}</p>
        </Notice>
      )}

      {anchor.status === 'invoice_mismatch' && (
        <Notice Icon={XCircle} tone="amber">
          <p>{t('verify.anchor.invoiceMismatch')}</p>
        </Notice>
      )}

      {anchor.status === 'archived' && (
        <Notice Icon={Archive} tone="amber" testId="anchor-archived-notice">
          <p className="font-semibold">{t('verify.anchor.archived.title')}</p>
          <p className="mt-0.5">{t('verify.anchor.archived.body')}</p>
          {report.source === 'api' && report.receipt.id && (
            hasOwnerSession ? (
              <div className="mt-3 space-y-2">
                <button
                  type="button"
                  onClick={() => void handleRestore()}
                  disabled={restoring}
                  className="btn btn-outline text-xs"
                  data-testid="restore-anchor-button"
                >
                  {restoring ? t('verify.anchor.archived.restoring') : t('verify.anchor.archived.restore')}
                </button>
                {restoreError && (
                  <p role="alert" className="text-xs text-red-700">
                    {restoreError}
                  </p>
                )}
              </div>
            ) : (
              <p className="mt-2 text-xs">{t('verify.anchor.archived.sellerSignInRequired')}</p>
            )
          )}
        </Notice>
      )}

      {anchor.status === 'unconfigured' && (
        <Notice Icon={AlertTriangle} tone="slate" testId="anchor-unconfigured-notice">
          <p>{t('verify.anchor.unconfigured')}</p>
        </Notice>
      )}

      {anchor.status === 'unavailable' && (
        <Notice Icon={CloudOff} tone="amber">
          <p>{t('verify.anchor.unavailable')}</p>
          {anchor.detail && <p className="mt-0.5 font-mono text-xs">{t('verify.detail', { detail: anchor.detail })}</p>}
        </Notice>
      )}
    </section>
  );
}

function ReportView({
  report,
  onRestoreComplete,
}: {
  report: ReceiptVerificationReport;
  onRestoreComplete?: () => void;
}) {
  const display = OUTCOMES[report.outcome];
  const StatusIcon = display.Icon;
  const inputs = report.digestInputs;

  return (
    <>
      <section
        className={`card border-2 ${display.containerClass}`}
        role="status"
        aria-live="polite"
        data-testid="verify-outcome"
        data-outcome={report.outcome}
      >
        <div className="flex items-start gap-3">
          <StatusIcon className="w-7 h-7 shrink-0 mt-0.5" aria-hidden="true" />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xl font-bold">{t(display.label)}</h2>
              <span
                className={`text-xs font-semibold uppercase tracking-wide px-2.5 py-0.5 rounded-full border ${display.badgeClass}`}
              >
                {t(report.source === 'json' ? 'verify.source.json' : 'verify.source.api')}
              </span>
            </div>
            <p className="text-sm mt-1.5 leading-relaxed">{t(display.summary)}</p>
            {report.detail && (
              <p className="text-xs mt-1 font-mono break-all">{t('verify.detail', { detail: report.detail })}</p>
            )}
          </div>
        </div>

        {report.mismatches.length > 0 && (
          <div className="mt-4 space-y-2 border-t border-red-200 pt-4">
            <h3 className="text-sm font-semibold uppercase tracking-wide text-red-900">
              {t('verify.mismatches.title')}
            </h3>
            <ul className="space-y-2">
              {report.mismatches.map((mismatch, index) => (
                <li
                  key={`${mismatch.field}-${index}`}
                  className="rounded-md bg-white/90 border border-red-200 p-3 text-sm text-gray-900"
                  data-field={mismatch.field}
                >
                  <p className="font-semibold text-red-900">
                    {t(MISMATCH_KEYS[mismatch.field], { network: report.configuredNetwork })}
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2 text-xs font-mono">
                    <div className="bg-red-50/70 rounded p-2 break-all">
                      <span className="block text-[10px] font-sans uppercase text-gray-500">
                        {t('verify.expected')}
                      </span>
                      {shown(mismatch.expected)}
                    </div>
                    <div className="bg-red-50/70 rounded p-2 break-all">
                      <span className="block text-[10px] font-sans uppercase text-gray-500">
                        {t('verify.actual')}
                      </span>
                      {shown(mismatch.actual)}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {inputs && report.computedDigest && (
        <section className="card space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
            <div>
              <h3 className="text-lg font-semibold text-gray-900">{t('verify.digest.title')}</h3>
              <p className="text-xs text-gray-600">{t('verify.digest.subtitle')}</p>
            </div>
            <CopyButton
              text={report.computedDigest}
              label={t('verify.digest.copy')}
              copiedLabel={t('verify.digest.copied')}
            />
          </div>

          <div className="bg-gray-50 border border-gray-200 rounded-md p-3">
            <p className="text-xs uppercase tracking-wide text-gray-500 mb-1">{t('verify.digest.sha256')}</p>
            <p
              className="font-mono text-xs sm:text-sm text-gray-900 break-all select-all"
              data-testid="computed-digest"
            >
              {report.computedDigest}
            </p>
          </div>

          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
            <DigestField label="verify.field.domain" value={inputs.domain} />
            <DigestField label="verify.field.version" value={String(inputs.version)} />
            <DigestField label="verify.field.networkPassphrase" value={inputs.networkPassphrase} wide />
            <DigestField label="verify.field.txHash" value={inputs.txHash} wide />
            <DigestField label="verify.field.ledger" value={String(inputs.ledger)} />
            <DigestField label="verify.field.invoiceId" value={shown(inputs.invoiceId)} />
            <DigestField label="verify.field.seller" value={inputs.seller} wide />
            <DigestField label="verify.field.payer" value={shown(inputs.payer)} wide />
            <DigestField
              label="verify.field.amount"
              value={t('verify.digest.amountValue', {
                amount: inputs.amount,
                asset: inputs.assetCode,
                stroops: inputs.amountStroops,
              })}
            />
            <DigestField label="verify.field.assetCode" value={inputs.assetCode} />
            <DigestField
              label="verify.field.assetIssuer"
              value={inputs.assetIssuer ?? t('verify.digest.nativeIssuer')}
              wide
            />
            <DigestField label="verify.field.memo" value={shown(inputs.memo)} wide />
          </dl>
        </section>
      )}

      {report.horizon && (
        <section className="card space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
            <div>
              <h3 className="text-lg font-semibold text-gray-900">{t('verify.horizon.title')}</h3>
              <p className="text-xs text-gray-600">{t('verify.horizon.subtitle')}</p>
            </div>
            {report.receipt.paymentTxHash && report.configuredNetwork !== 'LOCAL' && (
              <a
                href={explorerTxUrl(report.receipt.paymentTxHash, report.configuredNetwork)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-teal-800 hover:underline"
              >
                {t('verify.horizon.explorer')}
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              </a>
            )}
          </div>

          {report.horizon.status === 'unavailable' ? (
            <Notice Icon={CloudOff} tone="amber">
              <p>{t('verify.horizon.unavailable')}</p>
            </Notice>
          ) : (
            <ul className="divide-y divide-gray-200">
              {report.horizon.checks.map((check) => (
                <li
                  key={check.field}
                  className="py-3 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 text-sm"
                  data-check={check.field}
                  data-matched={check.matched ? 'true' : 'false'}
                >
                  <div className="flex items-center gap-2 font-medium text-gray-900">
                    {check.matched ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
                    ) : (
                      <XCircle className="w-4 h-4 text-red-600 shrink-0" aria-hidden="true" />
                    )}
                    <span>{t(CHECK_KEYS[check.field])}</span>
                  </div>
                  <div className="text-xs font-mono text-gray-700 sm:text-right break-all">
                    <p>{t('verify.horizon.onChain', { value: checkValue(check.field, check.actual) })}</p>
                    {!check.matched && (
                      <p className="text-red-700">
                        {t('verify.horizon.expected', { value: checkValue(check.field, check.expected) })}
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <AnchorSection report={report} onRestoreComplete={onRestoreComplete} />
    </>
  );
}

export default function VerifyReceiptClient({ invoiceId }: VerifyReceiptClientProps) {
  const [state, setState] = useState<PageState>({ kind: 'loading' });
  const [proofJsonInput, setProofJsonInput] = useState('');
  const [proofJsonError, setProofJsonError] = useState<string | null>(null);
  const [verifyingJson, setVerifyingJson] = useState(false);
  const runIdRef = useRef(0);
  const configuredNetwork = getConfiguredNetworkName();

  const runApiVerification = useCallback(async () => {
    const runId = ++runIdRef.current;
    setState({ kind: 'loading' });
    setProofJsonError(null);

    try {
      const response = await invoiceApi.getById(invoiceId);
      const rawInvoice = response?.data as unknown as Record<string, unknown> | undefined;
      if (!rawInvoice || typeof rawInvoice !== 'object' || rawInvoice.id !== invoiceId) {
        if (runId === runIdRef.current) setState({ kind: 'not_found' });
        return;
      }
      const report = await verifyReceipt(sanitizePublicReceipt(rawInvoice), { source: 'api' });
      if (runId === runIdRef.current) setState({ kind: 'report', report });
    } catch (error) {
      if (runId !== runIdRef.current) return;
      setState({ kind: isNotFoundError(error) ? 'not_found' : 'api_unavailable' });
    }
  }, [invoiceId]);

  useEffect(() => {
    void runApiVerification();
  }, [runApiVerification]);

  const verifyProofJsonText = useCallback(async (rawText: string) => {
    const parsed = parseProofJson(rawText);
    if (!parsed.ok) {
      setProofJsonError(t(JSON_ERROR_KEYS[parsed.error], { fields: (parsed.fields ?? []).join(', ') }));
      return;
    }

    setProofJsonError(null);
    setVerifyingJson(true);
    const runId = ++runIdRef.current;
    setState({ kind: 'loading' });
    try {
      // API-free verification: never calls the Quittance API.
      const report = await verifyReceipt(parsed.receipt, { source: 'json' });
      if (runId === runIdRef.current) setState({ kind: 'report', report });
    } finally {
      if (runId === runIdRef.current) setVerifyingJson(false);
    }
  }, []);

  const handleJsonSubmit = (event: FormEvent) => {
    event.preventDefault();
    void verifyProofJsonText(proofJsonInput);
  };

  const handleFileUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      // Refuse an oversized file before reading any of it.
      if (file.size > MAX_PROOF_JSON_BYTES) {
        setProofJsonError(t(JSON_ERROR_KEYS.tooLarge));
        return;
      }
      const text = await file.text();
      setProofJsonInput(text);
      await verifyProofJsonText(text);
    } catch {
      setProofJsonError(t(JSON_ERROR_KEYS.readFailed));
    } finally {
      event.target.value = '';
    }
  };

  return (
    <div className="min-h-screen bg-logo-pattern py-8 sm:py-12 px-4">
      <header className="fixed top-0 left-0 right-0 z-50 premium-header border-b border-gray-200">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Link href="/" className="hover:opacity-90 transition-opacity">
              <span className="font-display text-xl tracking-tight text-[var(--ink)]">
                {t('ui.quittance.4488b8')}
              </span>
            </Link>
            <span className="text-xs font-medium uppercase tracking-wider text-[var(--muted)] border-l border-gray-300 pl-3">
              {t('verify.header.label')}
            </span>
          </div>
          <NetworkBadge />
        </div>
      </header>

      <main className="max-w-5xl mx-auto pt-20 space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-gray-900">{t('verify.title')}</h1>
            <p className="text-sm text-gray-600 mt-1">{t('verify.subtitle')}</p>
          </div>
          <button type="button" onClick={() => void runApiVerification()} className="btn btn-outline text-sm">
            <RefreshCw className="w-4 h-4" aria-hidden="true" />
            {t('verify.reload')}
          </button>
        </div>

        {state.kind === 'loading' && (
          <section className="card flex items-center gap-4" role="status" aria-live="polite">
            <Loader2 className="w-6 h-6 animate-spin text-teal-700 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold text-gray-900">{t('verify.loading.title')}</p>
              <p className="text-sm text-gray-600">{t('verify.loading.body')}</p>
            </div>
          </section>
        )}

        {state.kind === 'not_found' && (
          <section className="card border-slate-300 bg-slate-50" role="status" data-testid="verify-outcome">
            <div className="flex items-start gap-3">
              <Info className="w-6 h-6 text-slate-700 shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <h2 className="text-lg font-bold text-slate-900">{t('verify.notFound.title')}</h2>
                <p className="text-sm text-slate-700 mt-1">{t('verify.notFound.body')}</p>
                <p className="text-sm text-slate-600 mt-2">{t('verify.notFound.hint')}</p>
              </div>
            </div>
          </section>
        )}

        {state.kind === 'api_unavailable' && (
          <section
            className="card border-amber-300 bg-amber-50 text-amber-950"
            role="status"
            data-testid="verify-outcome"
            data-outcome="unavailable"
          >
            <div className="flex items-start gap-3">
              <CloudOff className="w-6 h-6 text-amber-800 shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <h2 className="text-lg font-bold">{t('verify.apiUnavailable.title')}</h2>
                <p className="text-sm mt-1">{t('verify.apiUnavailable.body')}</p>
              </div>
            </div>
          </section>
        )}

        {state.kind === 'report' && (
          <ReportView report={state.report} onRestoreComplete={() => void runApiVerification()} />
        )}

        <section className="card space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b pb-3">
            <div className="flex items-start gap-2.5">
              <FileJson className="w-5 h-5 text-teal-700 shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <h2 className="text-lg font-semibold text-gray-900">{t('verify.json.title')}</h2>
                <p className="text-xs text-gray-600 mt-0.5">
                  {t('verify.json.subtitle', { network: configuredNetwork })}
                </p>
              </div>
            </div>
            <label className="btn btn-outline text-xs cursor-pointer">
              <Upload className="w-4 h-4" aria-hidden="true" />
              {t('verify.json.upload')}
              <input
                type="file"
                accept=".json,application/json"
                onChange={(event) => void handleFileUpload(event)}
                className="sr-only"
                aria-label={t('verify.json.uploadAria')}
              />
            </label>
          </div>

          <form onSubmit={handleJsonSubmit} className="space-y-3">
            <div>
              <label htmlFor="proof-json-input" className="label">
                {t('verify.json.label')}
              </label>
              <textarea
                id="proof-json-input"
                rows={6}
                value={proofJsonInput}
                onChange={(event) => setProofJsonInput(event.target.value)}
                placeholder={t('verify.json.placeholder')}
                className="input font-mono text-xs"
              />
            </div>

            {proofJsonError && (
              <p role="alert" className="text-sm text-red-700">
                {proofJsonError}
              </p>
            )}

            <button type="submit" disabled={verifyingJson} className="btn btn-primary">
              {verifyingJson ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  {t('verify.json.submitting')}
                </>
              ) : (
                t('verify.json.submit')
              )}
            </button>
          </form>
        </section>
      </main>
    </div>
  );
}
