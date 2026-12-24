'use client';

import { t } from '@/lib/i18n/format';

import QRCodeDisplay from '@/components/QRCodeDisplay';

export interface PaymentQrCodesProps {
  paymentUrl: string;
  stellarPaymentUri: string;
  size?: number;
}

/**
 * Invoice pay surfaces show two encodings:
 * - Payment link: HTTPS URL to the Quittance pay page (browser / share).
 * - SEP-0007 URI: web+stellar:pay… for compatible Stellar wallets.
 * Copy actions always use these strings, never PNG data URLs.
 */
export default function PaymentQrCodes({
  paymentUrl,
  stellarPaymentUri,
  size = 200,
}: PaymentQrCodesProps) {
  return (
    <div className="space-y-8">
      <div>
        <h3 className="text-sm font-medium text-gray-700 text-center mb-3">
          {t('ui.payment.link.d6a195')}
        </h3>
        <p className="text-xs text-gray-500 text-center mb-4 max-w-sm mx-auto">
          {t('ui.opens.the.quittance.pay.page.in.a.browser.share.fe1fa5')}
        </p>
        <QRCodeDisplay value={paymentUrl} size={size} label="payment link" />
      </div>

      <div className="border-t pt-8">
        <h3 className="text-sm font-medium text-gray-700 text-center mb-3">
          {t('ui.sep.0007.wallet.payment.7f2053')}
        </h3>
        <p className="text-xs text-gray-500 text-center mb-4 max-w-sm mx-auto">
          {t('ui.scan.with.a.stellar.wallet.that.supports.sep.000.ca351d')}
        </p>
        <QRCodeDisplay value={stellarPaymentUri} size={size} label="SEP-0007 wallet payment URI" />
      </div>
    </div>
  );
}
