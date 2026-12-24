'use client';

import { useEffect, useRef, useState } from 'react';
import { useCountdown } from '@/lib/useCountdown';
import { formatDate } from '@/lib/utils';

const THRESHOLDS = [10 * 60_000, 60_000, 0];

/**
 * Countdown with a non-updating accessible name (#1268): the ticking text is
 * aria-hidden, a visually-hidden sentence gives the absolute expiry, and a
 * polite live region announces only 10m / 1m / expired thresholds.
 */
export default function Countdown({ expiresAt, className }: {
  expiresAt: string | Date;
  className?: string;
}) {
  const label = useCountdown(expiresAt);
  const expiry = new Date(expiresAt).getTime();
  const [announcement, setAnnouncement] = useState('');
  const announced = useRef<Set<number>>(new Set());

  useEffect(() => {
    const remaining = expiry - Date.now();
    for (const threshold of THRESHOLDS) {
      if (remaining <= threshold && !announced.current.has(threshold)) {
        announced.current.add(threshold);
        setAnnouncement(
          threshold === 0 ? 'Invoice expired'
            : threshold === 60_000 ? 'Invoice expires in 1 minute'
            : 'Invoice expires in 10 minutes',
        );
      }
    }
  }, [label, expiry]);

  return (
    <>
      <time dateTime={new Date(expiresAt).toISOString()} className={className}>
        <span aria-hidden="true">{label}</span>
        <span className="sr-only">Expires at {formatDate(expiresAt)}</span>
      </time>
      <span aria-live="polite" role="status" className="sr-only">{announcement}</span>
    </>
  );
}
