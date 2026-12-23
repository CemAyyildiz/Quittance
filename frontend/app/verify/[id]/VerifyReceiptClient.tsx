'use client';

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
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
import { invoiceApi } from '@/lib/api';
import { explorerTxUrl } from '@/lib/explorerUrl';
import CopyButton from '@/components/CopyButton';
import NetworkBadge from '@/components/NetworkBadge';
import { getConfiguredNetworkName } from '@/lib/receiptDigest';
import {
  parseProofJson,
  sanitizePublicReceipt,
  verifyReceipt,
  type ReceiptVerificationReport,
} from '@/lib/verifyReceipt';

interface VerifyReceiptClientProps {
  invoiceId: string;
}

type PageState =
  | { kind: 'loading' }
  | { kind: 'not_found'; message: string }
  | { kind: 'api_unavailable'; message: string }
  | { kind: 'report'; report: ReceiptVerificationReport };

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    status?: number;
    response?: { status?: number; data?: { code?: string } };
    message?: string;
  };
  if (err.response?.status === 404 || err.status === 404) return true;
  if (err.response?.data?.code === 'INVOICE_NOT_FOUND') return true;
  return false;
}

function outcomeDisplay(report: ReceiptVerificationReport) {
  switch (report.outcome) {
    case 'verified_and_anchored':
      return {
        label: 'Verified and anchored',
        summary:
          'The payment was verified directly on Stellar Horizon, the canonical receipt digest was recomputed in your browser, and the Soroban anchor contract matches it byte for byte.',
        containerClass: 'border-emerald-300 bg-emerald-50 text-emerald-950',
        badgeClass: 'bg-emerald-100 text-emerald-900 border-emerald-300',
        Icon: ShieldCheck,
      };
    case 'verified_not_anchored':
      return {
        label: 'Verified, not anchored',
        summary:
          report.notice ||
          'The payment was verified directly on Stellar Horizon and the canonical digest was recomputed in your browser, but no live on-chain anchor was confirmed.',
        containerClass: 'border-teal-300 bg-teal-50 text-teal-950',
        badgeClass: 'bg-teal-100 text-teal-900 border-teal-300',
        Icon: CheckCircle2,
      };
    case 'mismatch':
      return {
        label: 'Mismatch detected',
        summary:
          'One or more receipt fields or digests did not match independent Stellar verification. Review the differing values below before relying on this receipt.',
        containerClass: 'border-red-300 bg-red-50 text-red-950',
        badgeClass: 'bg-red-100 text-red-900 border-red-300',
        Icon: ShieldAlert,
      };
    case 'unavailable':
      return {
        label: 'Verification unavailable',
        summary:
          report.errorMessage ||
          'A required Stellar network endpoint could not be reached. No conclusion could be drawn; retry in a moment.',
        containerClass: 'border-amber-300 bg-amber-50 text-amber-950',
        badgeClass: 'bg-amber-100 text-amber-900 border-amber-300',
        Icon: CloudOff,
      };
    case 'not_paid':
      return {
        label: 'Nothing to verify',
        summary:
          report.notice ||
          'This invoice has not been paid yet, so there is no settled payment receipt to verify.',
        containerClass: 'border-slate-300 bg-slate-50 text-slate-900',
        badgeClass: 'bg-slate-100 text-slate-800 border-slate-300',
        Icon: Info,
      };
  }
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
      const rawInvoice = response?.data;
      if (
        !rawInvoice ||
        typeof rawInvoice !== 'object' ||
        (typeof (rawInvoice as { id?: unknown }).id === 'string' &&
          (rawInvoice as { id: string }).id !== invoiceId)
      ) {
        if (runId !== runIdRef.current) return;
        setState({
          kind: 'not_found',
          message: 'No invoice matched this verification link.',
        });
        return;
      }

      const sanitized = sanitizePublicReceipt(rawInvoice as Record<string, unknown>);
      const report = await verifyReceipt(sanitized, { source: 'api' });
      if (runId !== runIdRef.current) return;
      setState({ kind: 'report', report });
    } catch (error) {
      if (runId !== runIdRef.current) return;
      if (isNotFoundError(error)) {
        setState({
          kind: 'not_found',
          message: 'No invoice matched this verification link.',
        });
        return;
      }
      setState({
        kind: 'api_unavailable',
        message:
          error instanceof Error
            ? `Could not reach the Quittance API (${error.message}). You can still paste or upload a proof JSON below to verify directly against Stellar.`
            : 'Could not reach the Quittance API. You can still paste or upload a proof JSON below to verify directly against Stellar.',
      });
    }
  }, [invoiceId]);

  useEffect(() => {
    void runApiVerification();
  }, [runApiVerification]);

  const verifyProofJsonText = useCallback(async (rawText: string) => {
    const parsed = parseProofJson(rawText);
    if (!parsed.ok) {
      setProofJsonError(parsed.error);
      return;
    }

    setProofJsonError(null);
    setVerifyingJson(true);
    const runId = ++runIdRef.current;
    setState({ kind: 'loading' });

    try {
      // Offline / API-free verification: never calls invoiceApi.
      const report = await verifyReceipt(parsed.receipt, { source: 'json' });
      if (runId !== runIdRef.current) return;
      setState({ kind: 'report', report });
    } finally {
      if (runId === runIdRef.current) {
        setVerifyingJson(false);
      }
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
      const text = await file.text();
      setProofJsonInput(text);
      await verifyProofJsonText(text);
    } catch {
      setProofJsonError('Could not read the selected file.');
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
                Quittance
              </span>
            </Link>
            <span className="text-xs font-medium uppercase tracking-wider text-[var(--muted)] border-l border-gray-300 pl-3">
              Receipt Verification
            </span>
          </div>
          <NetworkBadge />
        </div>
      </header>

      <main className="max-w-5xl mx-auto pt-20 space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-gray-900">Independent Receipt Verification</h1>
            <p className="text-sm text-gray-600 mt-1">
              Wallet-free verification computed in your browser against Stellar Horizon and the
              Soroban anchor contract.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void runApiVerification()}
            className="btn btn-outline text-sm"
          >
            <RefreshCw className="w-4 h-4" aria-hidden="true" />
            Reload from API
          </button>
        </div>

        {state.kind === 'loading' && (
          <section className="card flex items-center gap-4" role="status" aria-live="polite">
            <Loader2 className="w-6 h-6 animate-spin text-teal-700 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold text-gray-900">Verifying receipt…</p>
              <p className="text-sm text-gray-600">
                Recomputing canonical SHA-256 digest and querying Stellar Horizon and Soroban RPC.
              </p>
            </div>
          </section>
        )}

        {state.kind === 'not_found' && (
          <section
            className="card border-slate-300 bg-slate-50"
            role="status"
            data-testid="verify-outcome"
          >
            <div className="flex items-start gap-3">
              <Info className="w-6 h-6 text-slate-700 shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <h2 className="text-lg font-bold text-slate-900">Invoice not found</h2>
                <p className="text-sm text-slate-700 mt-1">{state.message}</p>
                <p className="text-sm text-slate-600 mt-2">
                  If you have an exported proof JSON, paste or upload it below to verify it
                  directly against Stellar without the Quittance API.
                </p>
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
                <h2 className="text-lg font-bold">Verification unavailable</h2>
                <p className="text-sm mt-1">{state.message}</p>
              </div>
            </div>
          </section>
        )}

        {state.kind === 'report' && (() => {
          const { report } = state;
          const display = outcomeDisplay(report);
          const StatusIcon = display.Icon;

          return (
            <>
              <section
                className={`card border-2 ${display.containerClass}`}
                role="status"
                aria-live="polite"
                data-testid="verify-outcome"
                data-outcome={report.outcome}
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="flex items-start gap-3">
                    <StatusIcon className="w-7 h-7 shrink-0 mt-0.5" aria-hidden="true" />
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-xl font-bold">{display.label}</h2>
                        <span
                          className={`text-xs font-semibold uppercase tracking-wide px-2.5 py-0.5 rounded-full border ${display.badgeClass}`}
                        >
                          {report.source === 'json' ? 'Proof JSON (API-free)' : 'Public Invoice'}
                        </span>
                      </div>
                      <p className="text-sm mt-1.5 leading-relaxed">{display.summary}</p>
                    </div>
                  </div>
                </div>

                {report.mismatches.length > 0 && (
                  <div className="mt-4 space-y-2 border-t border-red-200 pt-4">
                    <h3 className="text-sm font-semibold uppercase tracking-wide text-red-900">
                      Differing Fields
                    </h3>
                    <ul className="space-y-2">
                      {report.mismatches.map((mismatch, index) => (
                        <li
                          key={`${mismatch.field}-${index}`}
                          className="rounded-md bg-white/90 border border-red-200 p-3 text-sm text-gray-900"
                        >
                          <p className="font-semibold text-red-900">
                            Mismatch in <span className="font-mono">{mismatch.field}</span>
                          </p>
                          <p className="text-gray-700 mt-0.5">{mismatch.detail}</p>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2 text-xs font-mono">
                            <div className="bg-red-50/70 rounded p-2 break-all">
                              <span className="block text-[10px] font-sans uppercase text-gray-500">
                                Expected
                              </span>
                              {mismatch.expected}
                            </div>
                            <div className="bg-red-50/70 rounded p-2 break-all">
                              <span className="block text-[10px] font-sans uppercase text-gray-500">
                                Actual
                              </span>
                              {mismatch.actual}
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>

              {report.digestInputs && report.computedDigest && (
                <section className="card space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
                    <div>
                      <h3 className="text-lg font-semibold text-gray-900">
                        Canonical Receipt Digest
                      </h3>
                      <p className="text-xs text-gray-600">
                        Recomputed locally with Web Crypto SHA-256. Compare every field below with
                        your PDF receipt.
                      </p>
                    </div>
                    <CopyButton
                      text={report.computedDigest}
                      label="Copy digest"
                      copiedLabel="Digest copied"
                    />
                  </div>

                  <div className="bg-gray-50 border border-gray-200 rounded-md p-3">
                    <p className="text-xs uppercase tracking-wide text-gray-500 mb-1">
                      SHA-256 Digest
                    </p>
                    <p
                      className="font-mono text-xs sm:text-sm text-gray-900 break-all select-all"
                      data-testid="computed-digest"
                    >
                      {report.computedDigest}
                    </p>
                  </div>

                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                    <div className="bg-gray-50 rounded-md p-3">
                      <dt className="text-xs text-gray-500 uppercase">Domain</dt>
                      <dd className="font-mono text-xs text-gray-900 break-all mt-0.5">
                        {report.digestInputs.domain}
                      </dd>
                    </div>
                    <div className="bg-gray-50 rounded-md p-3">
                      <dt className="text-xs text-gray-500 uppercase">Version</dt>
                      <dd className="font-mono text-xs text-gray-900 mt-0.5">
                        {report.digestInputs.version}
                      </dd>
                    </div>
                    <div className="bg-gray-50 rounded-md p-3 sm:col-span-2">
                      <dt className="text-xs text-gray-500 uppercase">Network Passphrase</dt>
                      <dd className="font-mono text-xs text-gray-900 break-all mt-0.5">
                        {report.digestInputs.networkPassphrase}
                      </dd>
                    </div>
                    <div className="bg-gray-50 rounded-md p-3 sm:col-span-2">
                      <dt className="text-xs text-gray-500 uppercase">Transaction Hash</dt>
                      <dd className="font-mono text-xs text-gray-900 break-all mt-0.5">
                        {report.digestInputs.txHash}
                      </dd>
                    </div>
                    <div className="bg-gray-50 rounded-md p-3">
                      <dt className="text-xs text-gray-500 uppercase">Ledger</dt>
                      <dd className="font-mono text-xs text-gray-900 mt-0.5">
                        {report.digestInputs.ledger}
                      </dd>
                    </div>
                    <div className="bg-gray-50 rounded-md p-3">
                      <dt className="text-xs text-gray-500 uppercase">Invoice ID</dt>
                      <dd className="font-mono text-xs text-gray-900 break-all mt-0.5">
                        {report.digestInputs.invoiceId ?? '(none)'}
                      </dd>
                    </div>
                    <div className="bg-gray-50 rounded-md p-3 sm:col-span-2">
                      <dt className="text-xs text-gray-500 uppercase">Seller Address</dt>
                      <dd className="font-mono text-xs text-gray-900 break-all mt-0.5">
                        {report.digestInputs.seller}
                      </dd>
                    </div>
                    <div className="bg-gray-50 rounded-md p-3 sm:col-span-2">
                      <dt className="text-xs text-gray-500 uppercase">Payer Address</dt>
                      <dd className="font-mono text-xs text-gray-900 break-all mt-0.5">
                        {report.digestInputs.payer || '(empty)'}
                      </dd>
                    </div>
                    <div className="bg-gray-50 rounded-md p-3">
                      <dt className="text-xs text-gray-500 uppercase">Amount</dt>
                      <dd className="font-mono text-xs text-gray-900 mt-0.5">
                        {report.digestInputs.amount} {report.digestInputs.assetCode} (
                        {report.digestInputs.amountStroops} stroops)
                      </dd>
                    </div>
                    <div className="bg-gray-50 rounded-md p-3">
                      <dt className="text-xs text-gray-500 uppercase">Asset Code</dt>
                      <dd className="font-mono text-xs text-gray-900 mt-0.5">
                        {report.digestInputs.assetCode}
                      </dd>
                    </div>
                    <div className="bg-gray-50 rounded-md p-3 sm:col-span-2">
                      <dt className="text-xs text-gray-500 uppercase">Asset Issuer</dt>
                      <dd className="font-mono text-xs text-gray-900 break-all mt-0.5">
                        {report.digestInputs.assetIssuer ?? '(none — native XLM)'}
                      </dd>
                    </div>
                    <div className="bg-gray-50 rounded-md p-3 sm:col-span-2">
                      <dt className="text-xs text-gray-500 uppercase">Memo</dt>
                      <dd className="font-mono text-xs text-gray-900 break-all mt-0.5">
                        {report.digestInputs.memo ?? '(none)'}
                      </dd>
                    </div>
                  </dl>
                </section>
              )}

              {report.horizon && (
                <section className="card space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
                    <div>
                      <h3 className="text-lg font-semibold text-gray-900">
                        Stellar Horizon Payment Check
                      </h3>
                      <p className="text-xs text-gray-600">
                        Fetched directly from Horizon independently of the Quittance API.
                      </p>
                    </div>
                    {report.receipt.paymentTxHash && (
                      <a
                        href={explorerTxUrl(report.receipt.paymentTxHash, report.configuredNetwork)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 text-xs font-medium text-teal-800 hover:underline"
                      >
                        View on Stellar Expert
                        <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                      </a>
                    )}
                  </div>

                  {report.horizon.status === 'unavailable' ? (
                    <div className="flex items-start gap-2.5 text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-md p-3">
                      <CloudOff className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                      <p>{report.horizon.message}</p>
                    </div>
                  ) : (
                    <ul className="divide-y divide-gray-200">
                      {report.horizon.checks.map((check) => (
                        <li
                          key={check.field}
                          className="py-3 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 text-sm"
                        >
                          <div className="flex items-center gap-2 font-medium text-gray-900">
                            {check.matched ? (
                              <CheckCircle2
                                className="w-4 h-4 text-emerald-600 shrink-0"
                                aria-hidden="true"
                              />
                            ) : (
                              <XCircle
                                className="w-4 h-4 text-red-600 shrink-0"
                                aria-hidden="true"
                              />
                            )}
                            <span>{check.label}</span>
                          </div>
                          <div className="text-xs font-mono text-gray-700 sm:text-right break-all">
                            <p>On-chain: {check.actual}</p>
                            {!check.matched && (
                              <p className="text-red-700">Expected: {check.expected}</p>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}

              {report.anchor && (
                <section className="card space-y-3">
                  <div className="border-b pb-3">
                    <h3 className="text-lg font-semibold text-gray-900">
                      Soroban Anchor Contract Check
                    </h3>
                    <p className="text-xs text-gray-600">
                      Read-only contract simulation (no wallet, no signature, no fee).
                    </p>
                  </div>

                  {report.anchor.status === 'anchored' && (
                    <div className="space-y-2 text-sm">
                      <div className="flex items-center gap-2 font-medium">
                        {report.computedDigest &&
                        report.anchor.digest.toLowerCase() ===
                          report.computedDigest.toLowerCase() ? (
                          <>
                            <ShieldCheck
                              className="w-5 h-5 text-emerald-600 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="text-emerald-800">
                              On-chain anchor digest matches the recomputed digest.
                            </span>
                          </>
                        ) : (
                          <>
                            <XCircle className="w-5 h-5 text-red-600 shrink-0" aria-hidden="true" />
                            <span className="text-red-800">
                              On-chain anchor digest does not match the recomputed digest.
                            </span>
                          </>
                        )}
                      </div>
                      <div className="bg-gray-50 border border-gray-200 rounded-md p-3">
                        <p className="text-xs uppercase text-gray-500 mb-1">Anchored Digest</p>
                        <p
                          className="font-mono text-xs break-all text-gray-900"
                          data-testid="anchored-digest"
                        >
                          {report.anchor.digest}
                        </p>
                      </div>
                    </div>
                  )}

                  {report.anchor.status === 'not_anchored' && (
                    <div className="flex items-start gap-2.5 text-sm text-gray-700 bg-gray-50 border border-gray-200 rounded-md p-3">
                      <Info className="w-4 h-4 shrink-0 mt-0.5 text-gray-500" aria-hidden="true" />
                      <p>No anchor record exists in the contract for this invoice.</p>
                    </div>
                  )}

                  {report.anchor.status === 'archived' && (
                    <div
                      className="flex items-start gap-2.5 text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-md p-3"
                      data-testid="anchor-archived-notice"
                    >
                      <Archive className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                      <div>
                        <p className="font-semibold">Anchor entry is archived</p>
                        <p className="mt-0.5">{report.anchor.message}</p>
                      </div>
                    </div>
                  )}

                  {report.anchor.status === 'unconfigured' && (
                    <div
                      className="flex items-start gap-2.5 text-sm text-slate-800 bg-slate-50 border border-slate-200 rounded-md p-3"
                      data-testid="anchor-unconfigured-notice"
                    >
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-slate-600" aria-hidden="true" />
                      <p>{report.anchor.message}</p>
                    </div>
                  )}

                  {report.anchor.status === 'unavailable' && (
                    <div className="flex items-start gap-2.5 text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-md p-3">
                      <CloudOff className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                      <p>{report.anchor.message}</p>
                    </div>
                  )}
                </section>
              )}
            </>
          );
        })()}

        <section className="card space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b pb-3">
            <div className="flex items-start gap-2.5">
              <FileJson className="w-5 h-5 text-teal-700 shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <h2 className="text-lg font-semibold text-gray-900">
                  Verify a Proof JSON Offline (No Quittance API)
                </h2>
                <p className="text-xs text-gray-600 mt-0.5">
                  Paste or upload an exported receipt JSON. Verification runs directly against
                  Stellar ({configuredNetwork}) without contacting the Quittance API.
                </p>
              </div>
            </div>
            <label className="btn btn-outline text-xs cursor-pointer">
              <Upload className="w-4 h-4" aria-hidden="true" />
              Upload JSON file
              <input
                type="file"
                accept=".json,application/json"
                onChange={(event) => void handleFileUpload(event)}
                className="sr-only"
                aria-label="Upload proof JSON file"
              />
            </label>
          </div>

          <form onSubmit={handleJsonSubmit} className="space-y-3">
            <div>
              <label htmlFor="proof-json-input" className="label">
                Proof JSON
              </label>
              <textarea
                id="proof-json-input"
                rows={6}
                value={proofJsonInput}
                onChange={(event) => setProofJsonInput(event.target.value)}
                placeholder='{"id":"...","network":"TESTNET","status":"PAID","amount":10,"assetCode":"XLM","memo":"INV-001","sellerPublicKey":"G...","payerPublicKey":"G...","paymentTxHash":"...","ledger":12345}'
                className="input font-mono text-xs"
              />
            </div>

            {proofJsonError && (
              <p role="alert" className="text-sm text-red-700">
                {proofJsonError}
              </p>
            )}

            <button
              type="submit"
              disabled={verifyingJson}
              className="btn btn-primary"
            >
              {verifyingJson ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  Verifying Proof JSON…
                </>
              ) : (
                'Verify Proof JSON'
              )}
            </button>
          </form>
        </section>
      </main>
    </div>
  );
}
