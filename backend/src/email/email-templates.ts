/**
 * email-templates.ts
 *
 * Outbound email templates (issue #1261): invoice issued, payment reminder,
 * payment received (to the seller) and receipt (to the customer), each in
 * HTML and plain text.
 *
 * Every dynamic value is escaped for the part it lands in: HTML-escaped in
 * HTML, control characters stripped in text, and CR/LF removed from anything
 * that can reach a header (the subject), so a customer name or description
 * cannot inject headers or markup. Links are only ever http(s).
 */

export type EmailTemplate = 'invoice_issued' | 'payment_reminder' | 'payment_received' | 'receipt';

export const EMAIL_TEMPLATES: readonly EmailTemplate[] = [
  'invoice_issued',
  'payment_reminder',
  'payment_received',
  'receipt',
];

/** The invoice fields templates may show. */
export interface TemplateInvoice {
  id: string;
  amount: bigint | number | string;
  assetCode: string;
  memo: string;
  description?: string;
  customerName?: string;
  sellerName?: string;
  expiresAt?: Date | string;
  paidAt?: Date | string;
  paymentTxHash?: string;
  payerPublicKey?: string;
}

export interface TemplateLinks {
  /** Pay page (issued, reminder) or proof page (receipt, payment received). */
  invoiceUrl: string;
  unsubscribeUrl: string;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

/** Text body: keep newlines and tabs, drop other control characters. */
export function sanitizeText(value: unknown): string {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

/** Header value: one line, no control characters, bounded length. */
export function sanitizeHeader(value: unknown, max = 200): string {
  return String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Only absolute http(s) URLs are linked; anything else is dropped. */
export function safeUrl(value: string): string {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : '';
  } catch {
    return '';
  }
}

function shortId(id: string): string {
  return sanitizeHeader(id).slice(0, 8).toUpperCase();
}

function isoDate(value: Date | string | undefined): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC') : '';
}

interface Section {
  greeting: string;
  intro: string;
  details: Array<[string, string]>;
  action?: { label: string; url: string };
  outro?: string;
}

function renderText(section: Section, links: TemplateLinks): string {
  const lines = [sanitizeText(section.greeting), '', sanitizeText(section.intro), ''];
  for (const [label, value] of section.details) {
    if (value) lines.push(`- ${label}: ${sanitizeText(value)}`);
  }
  const action = section.action && safeUrl(section.action.url);
  if (action) lines.push('', `${section.action!.label}:`, action);
  if (section.outro) lines.push('', sanitizeText(section.outro));
  lines.push('', '---', 'Sent via Quittance, a Stellar payment platform.');
  const unsubscribe = safeUrl(links.unsubscribeUrl);
  if (unsubscribe) lines.push(`Stop these emails: ${unsubscribe}`);
  return lines.join('\n');
}

function renderHtml(title: string, section: Section, links: TemplateLinks): string {
  const details = section.details
    .filter(([, value]) => value)
    .map(
      ([label, value]) =>
        `<tr><td style="padding:4px 12px 4px 0;color:#666;font-weight:600">${escapeHtml(label)}</td>` +
        `<td style="padding:4px 0;color:#333;word-break:break-all">${escapeHtml(value)}</td></tr>`,
    )
    .join('');
  const actionUrl = section.action ? safeUrl(section.action.url) : '';
  const action = actionUrl
    ? `<p style="text-align:center;margin:24px 0"><a href="${escapeHtml(actionUrl)}" ` +
      `style="display:inline-block;background:#06b6d4;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none">` +
      `${escapeHtml(section.action!.label)}</a></p>` +
      `<p style="color:#666;font-size:13px">Or open this link: <span style="word-break:break-all">${escapeHtml(actionUrl)}</span></p>`
    : '';
  const unsubscribe = safeUrl(links.unsubscribeUrl);
  return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><title>${escapeHtml(title)}</title></head>
<body style="font-family:Arial,sans-serif;line-height:1.6;color:#333">
<div style="max-width:600px;margin:0 auto;padding:20px">
<h1 style="background:#06b6d4;color:#fff;padding:16px;text-align:center;font-size:20px">${escapeHtml(title)}</h1>
<p>${escapeHtml(section.greeting)}</p>
<p>${escapeHtml(section.intro)}</p>
<table style="background:#f9fafb;padding:12px;border-radius:8px;width:100%">${details}</table>
${action}
${section.outro ? `<p>${escapeHtml(section.outro)}</p>` : ''}
<p style="text-align:center;color:#666;font-size:12px;margin-top:30px">Sent via Quittance, a Stellar payment platform.<br>
${unsubscribe ? `<a href="${escapeHtml(unsubscribe)}" style="color:#666">Stop these emails</a>` : ''}</p>
</div>
</body>
</html>`;
}

function amountOf(invoice: TemplateInvoice): string {
  const amount = typeof invoice.amount === 'bigint'
    ? `${invoice.amount / 10_000_000n}.${(invoice.amount % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '')}`.replace(/\.$/, '')
    : invoice.amount;
  return `${amount} ${invoice.assetCode}`;
}

function sellerLabel(invoice: TemplateInvoice): string {
  return invoice.sellerName ? sanitizeHeader(invoice.sellerName, 80) : 'a Quittance seller';
}

export function renderEmail(
  template: EmailTemplate,
  invoice: TemplateInvoice,
  links: TemplateLinks,
): RenderedEmail {
  const greeting = invoice.customerName ? `Hello ${invoice.customerName},` : 'Hello,';
  const ref = shortId(invoice.id);
  let title: string;
  let subject: string;
  let section: Section;

  switch (template) {
    case 'invoice_issued':
      title = 'Invoice';
      subject = `Invoice ${ref} - ${amountOf(invoice)}`;
      section = {
        greeting,
        intro: `You have received an invoice from ${sellerLabel(invoice)}.`,
        details: [
          ['Amount', amountOf(invoice)],
          ['For', invoice.description ?? ''],
          ['Memo', invoice.memo],
          ['Due by', isoDate(invoice.expiresAt)],
        ],
        action: { label: 'Pay invoice', url: links.invoiceUrl },
      };
      break;
    case 'payment_reminder':
      title = 'Payment reminder';
      subject = `Reminder: invoice ${ref} is due soon`;
      section = {
        greeting,
        intro: `This is a reminder that an invoice from ${sellerLabel(invoice)} is still unpaid.`,
        details: [
          ['Amount', amountOf(invoice)],
          ['For', invoice.description ?? ''],
          ['Memo', invoice.memo],
          ['Due by', isoDate(invoice.expiresAt)],
        ],
        action: { label: 'Pay invoice', url: links.invoiceUrl },
      };
      break;
    case 'payment_received':
      title = 'Payment received';
      subject = `Payment received for invoice ${ref} - ${amountOf(invoice)}`;
      section = {
        greeting: 'Hello,',
        intro: 'An invoice you issued has been paid.',
        details: [
          ['Amount', amountOf(invoice)],
          ['Customer', invoice.customerName ?? ''],
          ['For', invoice.description ?? ''],
          ['Paid at', isoDate(invoice.paidAt)],
          ['Payer', invoice.payerPublicKey ?? ''],
          ['Transaction', invoice.paymentTxHash ?? ''],
        ],
        action: { label: 'View invoice', url: links.invoiceUrl },
      };
      break;
    case 'receipt':
      title = 'Payment receipt';
      subject = `Receipt for invoice ${ref} - ${amountOf(invoice)}`;
      section = {
        greeting,
        intro: `Thank you. Your payment to ${sellerLabel(invoice)} has been confirmed on the Stellar network.`,
        details: [
          ['Amount', amountOf(invoice)],
          ['For', invoice.description ?? ''],
          ['Paid at', isoDate(invoice.paidAt)],
          ['Transaction', invoice.paymentTxHash ?? ''],
        ],
        action: { label: 'View payment proof', url: links.invoiceUrl },
        outro: 'Keep this email or download the proof from the link above for your records.',
      };
      break;
  }

  return {
    subject: sanitizeHeader(subject),
    text: renderText(section, links),
    html: renderHtml(title, section, links),
  };
}
