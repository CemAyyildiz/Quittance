'use client';

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { MessageKey, MessageValues } from './en';
import { formatDateIntl, formatMessage, formatNumber, localeDir, resolveLocale, setActiveLocale, type Locale } from './format';

export interface I18n {
  locale: Locale;
  dir: 'ltr' | 'rtl';
  t: (key: MessageKey, values?: MessageValues) => string;
  formatNumber: (value: number) => string;
  formatDate: (value: Date | string) => string;
}

const I18nContext = createContext<I18n>({
  locale: 'en',
  dir: 'ltr',
  t: (key, values) => formatMessage(key, values, 'en'),
  formatNumber: (value) => formatNumber(value, 'en'),
  formatDate: (value) => formatDateIntl(value, 'en'),
});

export function useI18n(): I18n {
  return useContext(I18nContext);
}

/**
 * English is the only shipped language. Pseudo-locales are a dev/test QA
 * mode selected with ?lang=pseudo or ?lang=pseudo-rtl, mirrored to
 * sessionStorage so in-app navigation keeps the mode; ?lang=en clears it.
 * They are never offered to end users.
 */
export default function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState<Locale>('en');

  useEffect(() => {
    // Pseudo-locales are a development and test aid only.
    if (process.env.NODE_ENV === 'production') return;
    try {
      const param = new URLSearchParams(window.location.search).get('lang');
      if (param !== null) {
        const resolved = resolveLocale(param);
        if (resolved === 'en') window.sessionStorage.removeItem('quittance-lang');
        else window.sessionStorage.setItem('quittance-lang', param);
        setLocale(resolved);
      } else {
        setLocale(resolveLocale(window.sessionStorage.getItem('quittance-lang')));
      }
    } catch {
      setLocale('en');
    }
  }, []);

  useEffect(() => {
    setActiveLocale(locale);
    document.documentElement.lang = locale;
    document.documentElement.dir = localeDir(locale);
  }, [locale]);

  setActiveLocale(locale);
  const value = useMemo<I18n>(() => ({
    locale,
    dir: localeDir(locale),
    t: (key, values) => formatMessage(key, values, locale),
    formatNumber: (n) => formatNumber(n, locale),
    formatDate: (d) => formatDateIntl(d, locale),
  }), [locale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}
