import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { fetchInvoiceForPreview } from '@/lib/invoicePreview';
import { buildVerifyReceiptMetadata } from '@/lib/verifyMetadata';

interface VerifyLayoutProps {
  children: ReactNode;
  params: { id: string };
}

/**
 * Server-rendered metadata for `/verify/[id]`.
 * Runs without Freighter or browser APIs and never exposes customer email.
 */
export async function generateMetadata({
  params,
}: Pick<VerifyLayoutProps, 'params'>): Promise<Metadata> {
  const invoice = await fetchInvoiceForPreview(params.id);
  return buildVerifyReceiptMetadata(invoice);
}

export default function VerifyLayout({ children }: Pick<VerifyLayoutProps, 'children'>) {
  return children;
}
