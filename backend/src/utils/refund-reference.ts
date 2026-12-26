import { createHash } from 'crypto';

/** Stable Stellar text memo (28 ASCII bytes) that cannot equal the invoice memo by construction. */
export function getRefundReference(invoiceId: string): string {
  const digest = createHash('sha256').update(invoiceId, 'utf8').digest('hex').slice(0, 24);
  return `QRF-${digest}`;
}
