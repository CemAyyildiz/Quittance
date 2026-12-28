'use client';

import { t } from '@/lib/i18n/format';

import { CheckCircle, XCircle, Clock } from 'lucide-react';
import { explorerTxUrl } from '@/lib/explorerUrl';

interface PaymentStatusProps {
  status: 'PENDING' | 'ESCROWED' | 'PAID' | 'CLAIMABLE' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'EXPIRED' | 'CANCELLED' | 'UNCOLLECTIBLE';
  txHash?: string;
}

export default function PaymentStatus({ status, txHash }: PaymentStatusProps) {
  const getStatusIcon = () => {
    switch (status) {
      case 'PAID':
        return <CheckCircle aria-hidden="true" className="w-16 h-16 text-green-500" />;
      case 'EXPIRED':
        return <XCircle aria-hidden="true" className="w-16 h-16 text-red-500" />;
      case 'CANCELLED':
        return <XCircle aria-hidden="true" className="w-16 h-16 text-gray-500" />;
      case 'ESCROWED':
        return <Clock aria-hidden="true" className="w-16 h-16 text-cyan-500" />;
      case 'REFUNDED':
      case 'PARTIALLY_REFUNDED':
        return <CheckCircle aria-hidden="true" className="w-16 h-16 text-blue-500" />;
      case 'CLAIMABLE':
        return <Clock aria-hidden="true" className="w-16 h-16 text-sky-500" />;
      case 'UNCOLLECTIBLE':
        return <XCircle aria-hidden="true" className="w-16 h-16 text-gray-500" />;
      default:
        return <Clock aria-hidden="true" className="w-16 h-16 text-yellow-500" />;
    }
  };

  const getStatusMessage = () => {
    switch (status) {
      case 'PAID':
        return {
          title: 'Payment Successful!',
          description: 'This invoice has been paid.',
          color: 'text-green-600',
        };
      case 'EXPIRED':
        return {
          title: 'Invoice Expired',
          description: 'This invoice is no longer valid.',
          color: 'text-red-600',
        };
      case 'CANCELLED':
        return {
          title: 'Invoice Cancelled',
          description: 'This invoice has been cancelled.',
          color: 'text-gray-600',
        };
      case 'ESCROWED':
        return {
          title: 'Funds in Escrow',
          description: 'This payment is held in escrow until the seller releases it or refunds it.',
          color: 'text-cyan-700',
        };
      case 'CLAIMABLE':
        return {
          title: 'Funds Waiting to Be Claimed',
          description: 'The payer funded a claimable balance. The seller claims it from their dashboard.',
          color: 'text-sky-600',
        };
      case 'UNCOLLECTIBLE':
        return {
          title: 'Invoice Uncollectible',
          description: 'This invoice was marked uncollectible by the seller.',
          color: 'text-gray-600',
        };
      case 'REFUNDED':
        return {
          title: 'Payment Refunded',
          description: 'The seller returned this payment on Stellar.',
          color: 'text-blue-600',
        };
      case 'PARTIALLY_REFUNDED':
        return {
          title: 'Partially Refunded',
          description: 'The seller returned part of this payment on Stellar.',
          color: 'text-blue-600',
        };
      default:
        return {
          title: 'Waiting for Payment',
          description: 'Complete the payment to proceed.',
          color: 'text-yellow-600',
        };
    }
  };

  const statusInfo = getStatusMessage();

  return (
    <div className="card text-center">
      <div className="flex flex-col items-center gap-4">
        {getStatusIcon()}

        <div role="status" aria-label={statusInfo.title}>
          <h2 className={`text-2xl font-bold ${statusInfo.color}`}>{statusInfo.title}</h2>
          <p className="text-gray-600 mt-2">{statusInfo.description}</p>
        </div>

        {txHash && (
          <a
            href={explorerTxUrl(txHash)}
            aria-label={`View transaction ${txHash} on Stellar Explorer`}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-outline mt-4"
          >
            {t('ui.view.on.stellar.explorer.9eac5f')}
          </a>
        )}
      </div>
    </div>
  );
}
