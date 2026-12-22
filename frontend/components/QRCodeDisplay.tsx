'use client';

import { t } from '@/lib/i18n/format';

import { QRCodeSVG } from 'qrcode.react';
import { Copy, Check } from 'lucide-react';
import { useState } from 'react';
import { copyToClipboard } from '@/lib/utils';
import { toast } from 'sonner';
import { isBase64DataUrl } from '@/lib/qrPayload';

interface QRCodeDisplayProps {
  /** HTTPS payment URL or SEP-0007 URI to encode in the QR and copy — never a data URL. */
  value: string;
  title?: string;
  /** Accessible name for the QR image and copy control (#1268). */
  label?: string;
  size?: number;
  showCopy?: boolean;
}

export default function QRCodeDisplay({
  value,
  title,
  label = 'QR code',
  size = 256,
  showCopy = true,
}: QRCodeDisplayProps) {
  const [copied, setCopied] = useState(false);
  const shareable = !isBase64DataUrl(value);

  const handleCopy = async () => {
    if (!shareable) {
      toast.error(t('ui.nothing.shareable.to.copy.2e8b46'));
      return;
    }
    const success = await copyToClipboard(value);
    if (success) {
      setCopied(true);
      toast.success(t('ui.copied.to.clipboard.460308'));
      setTimeout(() => setCopied(false), 2000);
    } else {
      toast.error(t('ui.failed.to.copy.35654b'));
    }
  };

  return (
    <div className="flex flex-col items-center gap-4">
      {title && (
        <h3 className="text-lg font-semibold text-gray-900">{title}</h3>
      )}

      <div className="bg-white p-5 rounded-xl border-2 border-gray-200 shadow-lg">
        {shareable ? (
          <span role="img" aria-label={label}>
            <QRCodeSVG value={value} size={size} level="H" includeMargin={true} aria-hidden="true" />
          </span>
        ) : (
          <p className="text-sm text-red-600 text-center px-4 py-8 max-w-xs">
            {t('ui.qr.preview.unavailable.use.payment.link.or.sep.0.208eaf')}
          </p>
        )}
      </div>

      {showCopy && shareable && (
        <div className="w-full max-w-md">
          <div className="flex items-center gap-2 bg-gray-50 p-3 rounded-lg border border-gray-200">
            <code className="flex-1 text-xs text-gray-700 break-all font-mono" dir="ltr">
              {value}
            </code>
            <button
              onClick={handleCopy}
              className="btn btn-secondary p-2 shrink-0 hover:scale-105 transition-transform"
              aria-label={copied ? `Copied ${label}` : `Copy ${label}`}
            >
              {copied ? (
                <Check className="w-4 h-4 text-green-600" aria-hidden="true" />
              ) : (
                <Copy className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
