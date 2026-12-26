import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Receipts | Quittance',
  description: 'Review invoices paid by the connected wallet and download payment proofs.',
};

export default function ReceiptsLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return children;
}
