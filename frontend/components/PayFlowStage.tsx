'use client';

import { useEffect, useRef, useState } from 'react';
import { PAY_FLOW_STAGE_LABEL, type PayFlowMachine } from '@/lib/payFlow';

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
  const { state, context } = flow;
  const label = PAY_FLOW_STAGE_LABEL[state];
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
              <p>Do not pay again. Retry verification with the same transaction:</p>
              <code className="block break-all text-xs">{context.submittedTxHash}</code>
              <div className="flex flex-wrap justify-center gap-3">
                {onRetryVerify && (
                  <button type="button" className="btn btn-outline" onClick={onRetryVerify}>
                    Retry verification
                  </button>
                )}
                <a
                  className="btn btn-outline"
                  href={`${explorerBaseUrl}/tx/${context.submittedTxHash}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  View on explorer
                </a>
              </div>
            </div>
          )}
        </section>
      )}
    </>
  );
}
