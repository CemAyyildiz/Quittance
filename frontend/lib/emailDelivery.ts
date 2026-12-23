/**
 * Seller-facing email helpers (issue #1261): describing the delivery summary
 * the API attaches to an invoice, and deciding when to fall back to mailto:.
 */

export interface EmailDeliverySummary {
  lastSentAt?: string;
  lastTemplate?: 'invoice_issued' | 'payment_reminder' | 'payment_received' | 'receipt';
  lastStatus?: 'queued' | 'sending' | 'sent' | 'failed' | 'cancelled';
  queued: number;
  failed: number;
}

const TEMPLATE_LABELS: Record<NonNullable<EmailDeliverySummary['lastTemplate']>, string> = {
  invoice_issued: 'Invoice',
  payment_reminder: 'Reminder',
  payment_received: 'Payment notice',
  receipt: 'Receipt',
};

/** One short line for the invoice card, or null when nothing was emailed. */
export function describeEmailDelivery(
  summary: EmailDeliverySummary | undefined | null,
  formatDate: (iso: string) => string,
): string | null {
  if (!summary || !summary.lastTemplate) return null;
  const label = TEMPLATE_LABELS[summary.lastTemplate] ?? 'Email';
  switch (summary.lastStatus) {
    case 'queued':
    case 'sending':
      return `${label} email queued`;
    case 'failed':
      return `${label} email failed`;
    case 'cancelled':
      return summary.lastSentAt ? `Last emailed ${formatDate(summary.lastSentAt)}` : null;
    case 'sent':
      return `${label} emailed ${formatDate(summary.lastSentAt ?? '')}`.trim();
    default:
      return null;
  }
}

/** The API's error code, if the failure carries one. */
export function emailErrorCode(error: unknown): string | undefined {
  const code = (error as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
  return typeof code === 'string' ? code : undefined;
}

/** The server cannot send email: keep the mailto: fallback. */
export function shouldFallBackToMailto(error: unknown): boolean {
  return emailErrorCode(error) === 'SMTP_NOT_CONFIGURED';
}

export function emailErrorMessage(error: unknown): string {
  switch (emailErrorCode(error)) {
    case 'EMAIL_RATE_LIMITED':
      return 'Too many emails for now. Try again later.';
    case 'RECIPIENT_SUPPRESSED':
      return 'This customer has unsubscribed from your emails.';
    case 'CUSTOMER_EMAIL_REQUIRED':
      return 'Add a valid customer email first.';
    case 'TEMPLATE_NOT_APPLICABLE':
      return 'This email does not apply to the invoice in its current state.';
    default:
      return 'Could not queue the email.';
  }
}
