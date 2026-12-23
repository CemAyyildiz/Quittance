import type { Metadata } from 'next';
import { formatPreviewAmount, type InvoicePreviewSource } from './invoicePreview';

/**
 * Server-safe metadata builder for `/verify/[id]`.
 *
 * Intentionally reads ONLY `amount`, `assetCode`, and `sellerName` (when
 * present). It never includes customer email, seller email, payer email,
 * payer address, or memo, and never touches browser or Freighter APIs.
 */

const MISSING_TITLE = 'Verify Receipt | Quittance';
const MISSING_DESCRIPTION =
  'Independently verify a Quittance payment receipt against Stellar Horizon and the Soroban anchor contract.';

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function buildVerifyReceiptMetadata(
  invoice: InvoicePreviewSource | null | undefined,
): Metadata {
  if (!invoice) {
    return {
      title: MISSING_TITLE,
      description: MISSING_DESCRIPTION,
      openGraph: {
        title: MISSING_TITLE,
        description: MISSING_DESCRIPTION,
        siteName: 'Quittance',
        type: 'website',
      },
    };
  }

  const amount = formatPreviewAmount(invoice.amount);
  const asset = cleanText(invoice.assetCode);
  const seller = cleanText(invoice.sellerName);
  const amountAndAsset = [amount, asset].filter(Boolean).join(' ');

  const title = amountAndAsset
    ? seller
      ? `Verify ${amountAndAsset} receipt from ${seller} | Quittance`
      : `Verify ${amountAndAsset} receipt | Quittance`
    : seller
      ? `Verify receipt from ${seller} | Quittance`
      : MISSING_TITLE;

  const description = amountAndAsset
    ? seller
      ? `Independent Stellar payment and anchor verification for ${amountAndAsset} issued by ${seller}.`
      : `Independent Stellar payment and anchor verification for ${amountAndAsset}.`
    : MISSING_DESCRIPTION;

  return {
    title,
    description,
    openGraph: {
      title,
      description,
      siteName: 'Quittance',
      type: 'website',
    },
  };
}
