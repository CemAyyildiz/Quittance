'use client';

import { t } from '@/lib/i18n/format';

import { useEffect, useId, useRef, type ReactNode } from 'react';

/** Accessible modal dialog (#1268): focus trap, Escape, focus restore. */
export default function ConfirmDialog({
  open, title, description, confirmLabel, busy = false, danger = false,
  onCancel, onConfirm, children,
}: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  busy?: boolean;
  danger?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  children?: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<Element | null>(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    if (!open) return;
    triggerRef.current = document.activeElement;
    const panel = panelRef.current;
    const focusables = () =>
      Array.from(panel?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ) ?? []);
    (focusables()[0] ?? panel)?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onCancel(); }
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (!items.length) return;
      const first = items[0]; const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      (triggerRef.current as HTMLElement | null)?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 px-4"
      role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descId}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}
    >
      <div ref={panelRef} tabIndex={-1} className="card w-full max-w-md">
        <h2 id={titleId} className="text-xl font-bold text-gray-900 mb-3">{title}</h2>
        <p id={descId} className="text-sm text-gray-600 mb-5">{description}</p>
        {children}
        <div className="flex justify-end gap-3">
          <button type="button" className="btn btn-outline" onClick={onCancel} disabled={busy}>{t('ui.cancel.77dfd2')}</button>
          <button
            type="button" aria-busy={busy} disabled={busy}
            className={danger ? 'btn bg-red-700 text-white hover:bg-red-800' : 'btn btn-primary'}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
