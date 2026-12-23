import { describe, it, expect } from 'vitest';
import {
  describeEmailDelivery,
  emailErrorMessage,
  shouldFallBackToMailto,
} from '../emailDelivery';

const fmt = (iso: string) => `at ${iso}`;

describe('describeEmailDelivery', () => {
  it('describes nothing when no email exists', () => {
    expect(describeEmailDelivery(undefined, fmt)).toBeNull();
    expect(describeEmailDelivery({ queued: 0, failed: 0 }, fmt)).toBeNull();
  });

  it('describes sent, queued, failed and cancelled messages', () => {
    expect(
      describeEmailDelivery(
        { lastTemplate: 'invoice_issued', lastStatus: 'sent', lastSentAt: 'T1', queued: 0, failed: 0 },
        fmt,
      ),
    ).toBe('Invoice emailed at T1');
    expect(describeEmailDelivery({ lastTemplate: 'receipt', lastStatus: 'queued', queued: 1, failed: 0 }, fmt)).toBe(
      'Receipt email queued',
    );
    expect(
      describeEmailDelivery({ lastTemplate: 'payment_reminder', lastStatus: 'failed', queued: 0, failed: 1 }, fmt),
    ).toBe('Reminder email failed');
    expect(
      describeEmailDelivery(
        { lastTemplate: 'payment_reminder', lastStatus: 'cancelled', lastSentAt: 'T0', queued: 0, failed: 0 },
        fmt,
      ),
    ).toBe('Last emailed at T0');
  });
});

describe('email errors', () => {
  it('falls back to mailto only when SMTP is not configured', () => {
    expect(shouldFallBackToMailto({ response: { data: { code: 'SMTP_NOT_CONFIGURED' } } })).toBe(true);
    expect(shouldFallBackToMailto({ response: { data: { code: 'EMAIL_RATE_LIMITED' } } })).toBe(false);
    expect(shouldFallBackToMailto(new Error('network'))).toBe(false);
  });

  it('maps codes to readable messages', () => {
    expect(emailErrorMessage({ response: { data: { code: 'EMAIL_RATE_LIMITED' } } })).toMatch(/Too many/);
    expect(emailErrorMessage(new Error('x'))).toBe('Could not queue the email.');
  });
});
