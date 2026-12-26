'use client';

import { t } from '@/lib/i18n/format';

import { useEffect, useRef, useState } from 'react';
import type { PayFlowMachine, PayFlowState } from '@/lib/payFlow';
import { useI18n } from '@/lib/i18n/I18nProvider';
import type { MessageKey } from '@/lib/i18n/en';

const STAGE_KEYS: Record<PayFlowState, MessageKey> = {
  loading: 'pay.stage.loading',
  'not-found': 'pay.stage.notFound',
  payable: 'pay.stage.payable',
  'needs-funding': 'pay.stage.needsFunding',
  building: 'pay.stage.building',
  'awaiting-signature': 'pay.stage.awaitingSignature',
  submitting: 'pay.stage.submitting',
  confirming: 'pay.stage.confirming',
  verifying: 'pay.stage.verifying',
  'partially-paid': 'pay.stage.partiallyPaid',
  claimable: 'pay.stage.claimable',
  settled: 'pay.stage.settled',
  expired: 'pay.stage.expired',
  voided: 'pay.stage.voided',
  'error-recoverable': 'pay.stage.errorRecoverable',
  'error-final': 'pay.stage.errorFinal',
};

/**
 * Presentational stage banner for the pay flow (#1271): renders purely from
 * machine state. The single polite live region announces stage changes;
 * errors use an assertive region (#1268).
 */
export default function PayFlowStage({
  flow,
  explorerBaseUrl,
  onRetryVerify,
}: {
  flow: PayFlowMachine;
  explorerBaseUrl: string;
  onRetryVerify?: () => void;
}) {
  const { t } = useI18n();
  const { state, context } = flow;
  const label = t(STAGE_KEYS[state]);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstRender = useRef(true);
  // Announcement queue: consecutive stages (submitted -> verified) are both
  // conveyed instead of overwriting one live region (#1268).
  const [announcements, setAnnouncements] = useState<string[]>([]);
  useEffect(() => {
    setAnnouncements((prev) => [...prev.slice(-3), label]);
    if (firstRender.current) { firstRender.current = false; return; }
    if (state !== 'payable') headingRef.current?.focus();
  }, [label, state]);
  const isError = state === 'error-recoverable' || state === 'error-final';
  const showBanner = !['loading', 'payable', 'partially-paid'].includes(state);

  return (
    <>
      {announcements.map((text, i) => (
        <div key={`${i}-${text}`} aria-live="polite" role="status" className="sr-only">{text}</div>
      ))}
      {isError && context.error && (
        <div aria-live="assertive" className="sr-only">
          {context.error}
        </div>
      )}
      {showBanner && (
        <section
          aria-label={label}
          data-pay-flow-state={state}
          className="card mb-6 text-center"
        >
          <h2 ref={headingRef} tabIndex={-1} data-pay-flow-heading className="text-xl font-semibold text-gray-900">
            {label}
          </h2>
          {context.error && <p className="mt-2 text-sm text-red-700">{context.error}</p>}
          {state === 'error-recoverable' && context.submittedTxHash && (
            <div className="mt-3 space-y-2 text-sm">
              <p>{t('ui.do.not.pay.again.retry.verification.with.the.sam.86148e')}</p>
              <code className="block break-all text-xs">{context.submittedTxHash}</code>
              <div className="flex flex-wrap justify-center gap-3">
                {onRetryVerify && (
                  <button type="button" className="btn btn-outline" onClick={onRetryVerify}>
                    {t('ui.retry.verification.a113d8')}
                  </button>
                )}
                <a
                  className="btn btn-outline"
                  href={`${explorerBaseUrl}/tx/${context.submittedTxHash}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t('ui.view.on.explorer.60b645')}
                </a>
              </div>
            </div>
          )}
        </section>
      )}
    </>
  );
}
