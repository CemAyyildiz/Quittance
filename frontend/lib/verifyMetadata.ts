import type { Metadata } from 'next';
import { formatMessage } from './i18n/format';
import { formatPreviewAmount, type InvoicePreviewSource } from './invoicePreview';

/**
 * Server-safe metadata builder for `/verify/[id]`.
 *
 * Reads ONLY `amount`, `assetCode`, and `sellerName` (when present). It never
 * includes customer email, seller email, payer email, payer address, or memo,
 * and never touches browser or Freighter APIs.
 */

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function metadata(title: string, description: string): Metadata {
  return {
    title,
    description,
    openGraph: { title, description, siteName: 'Quittance', type: 'website' },
  };
}

export function buildVerifyReceiptMetadata(
  invoice: InvoicePreviewSource | null | undefined,
): Metadata {
  const fallbackTitle = formatMessage('verify.meta.title');
  const fallbackDescription = formatMessage('verify.meta.description');
  if (!invoice) return metadata(fallbackTitle, fallbackDescription);

  const amount = [formatPreviewAmount(invoice.amount), cleanText(invoice.assetCode)]
    .filter(Boolean)
    .join(' ');
  const seller = cleanText(invoice.sellerName);

  const title = amount
    ? seller
      ? formatMessage('verify.meta.titleAmountSeller', { amount, seller })
      : formatMessage('verify.meta.titleAmount', { amount })
    : seller
      ? formatMessage('verify.meta.titleSeller', { seller })
      : fallbackTitle;
  const description = amount
    ? seller
      ? formatMessage('verify.meta.descriptionAmountSeller', { amount, seller })
      : formatMessage('verify.meta.descriptionAmount', { amount })
    : fallbackDescription;

  return metadata(title, description);
}
