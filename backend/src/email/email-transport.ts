/**
 * email-transport.ts
 *
 * The SMTP side of the outbox (issue #1261): a transport interface (nodemailer
 * in production, a fake in tests) and the classification of failures into
 * transient (retry with backoff) and permanent (give up; suppress the
 * recipient when the server rejected the address).
 */

import nodemailer, { type Transporter } from 'nodemailer';
import { getSmtpConfig, type SmtpConfig } from '../utils/smtp';

export interface OutboundMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
}

export interface EmailTransport {
  /** Whether the transport can send at all (SMTP configured). */
  isConfigured(): boolean;
  send(message: OutboundMessage): Promise<void>;
}

export type FailureKind = 'transient' | 'permanent' | 'rejected-recipient';

/** SMTP reply codes that mean "this mailbox does not exist / will not accept". */
const RECIPIENT_REJECTED_CODES = new Set([550, 551, 553]);

const TRANSIENT_ERROR_CODES = new Set([
  'ECONNECTION',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ESOCKET',
  'EDNS',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
]);

/**
 * Decide what to do with a send failure. 5xx replies are permanent; a 5xx on
 * the recipient (550/551/553, or nodemailer's envelope rejection) means the
 * address itself was refused. Everything else, including 4xx replies and
 * network errors, is worth retrying.
 */
export function classifySmtpError(error: unknown): FailureKind {
  const err = error as { responseCode?: unknown; code?: unknown; rejected?: unknown } | null;
  const responseCode = typeof err?.responseCode === 'number' ? err.responseCode : undefined;
  const code = typeof err?.code === 'string' ? err.code : undefined;

  if (code === 'EENVELOPE' && (responseCode === undefined || responseCode >= 500)) {
    return 'rejected-recipient';
  }
  if (responseCode !== undefined && responseCode >= 500 && responseCode < 600) {
    return RECIPIENT_REJECTED_CODES.has(responseCode) ? 'rejected-recipient' : 'permanent';
  }
  if (responseCode !== undefined && responseCode >= 400 && responseCode < 500) return 'transient';
  if (code && TRANSIENT_ERROR_CODES.has(code)) return 'transient';
  if (code === 'EAUTH') return 'transient'; // misconfiguration; fixable without dropping mail
  return 'transient';
}

/** Short, credential-free description of a failure for the outbox row. */
export function describeSmtpError(error: unknown): string {
  const err = error as { responseCode?: unknown; code?: unknown; message?: unknown } | null;
  const parts = [
    typeof err?.code === 'string' ? err.code : null,
    typeof err?.responseCode === 'number' ? String(err.responseCode) : null,
    typeof err?.message === 'string' ? err.message : String(error),
  ].filter(Boolean);
  return parts.join(' ').replace(/\s+/g, ' ').slice(0, 300);
}

/** nodemailer over the SMTP_* configuration; one pooled transporter per config. */
export class SmtpTransport implements EmailTransport {
  private transporter: Transporter | null = null;
  private configKey = '';

  isConfigured(): boolean {
    return getSmtpConfig() !== null;
  }

  private transporterFor(config: SmtpConfig): Transporter {
    const key = `${config.host}:${config.port}:${config.secure}:${config.user}`;
    if (!this.transporter || key !== this.configKey) {
      this.transporter?.close();
      this.transporter = nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: { user: config.user, pass: config.pass },
        pool: true,
      });
      this.configKey = key;
    }
    return this.transporter;
  }

  async send(message: OutboundMessage): Promise<void> {
    const config = getSmtpConfig();
    if (!config) throw Object.assign(new Error('SMTP is not configured'), { code: 'ENOTCONFIGURED' });
    await this.transporterFor(config).sendMail({
      from: config.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
      headers: message.headers,
    });
  }

  close(): void {
    this.transporter?.close();
    this.transporter = null;
  }
}
