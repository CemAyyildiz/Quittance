'use client';

import { t } from '@/lib/i18n/format';
import { Loader2, LogIn } from 'lucide-react';

interface SellerSignInProps {
  onSignIn: () => void;
  signingIn: boolean;
  failed: boolean;
  /** Card layout for a page section; `inline` for a row of seller actions. */
  variant?: 'card' | 'inline';
}

/**
 * Shown to a connected seller without a valid session: the wallet signs a
 * one-time challenge (never a payment) and seller pages load after that.
 */
export default function SellerSignIn({ onSignIn, signingIn, failed, variant = 'card' }: SellerSignInProps) {
  const inline = variant === 'inline';
  return (
    <div className={inline ? 'space-y-2' : 'card text-center py-12 max-w-lg mx-auto'}>
      <p className={inline ? 'text-sm text-gray-600' : 'text-gray-600 mb-6'}>{t('session.required')}</p>
      <div className={inline ? 'flex' : 'flex justify-center'}>
        <button
          type="button"
          onClick={onSignIn}
          disabled={signingIn}
          aria-busy={signingIn}
          className="btn btn-primary inline-flex items-center gap-2"
        >
          {signingIn ? (
            <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
          ) : (
            <LogIn className="w-5 h-5" aria-hidden="true" />
          )}
          {signingIn ? t('session.signingIn') : t('session.signIn')}
        </button>
      </div>
      {failed && (
        <p role="alert" className="text-sm text-red-700 mt-3">
          {t('session.failed')}
        </p>
      )}
    </div>
  );
}
