import VerifyReceiptClient from './VerifyReceiptClient';

interface VerifyPageProps {
  params: { id: string };
}

export default function VerifyReceiptPage({ params }: VerifyPageProps) {
  return <VerifyReceiptClient invoiceId={params.id} />;
}
