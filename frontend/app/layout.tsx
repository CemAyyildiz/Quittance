import { t } from '@/lib/i18n/format';
import type { Metadata } from 'next';
import { Instrument_Serif } from 'next/font/google';
import { GeistSans } from 'geist/font/sans';
import { Analytics } from '@vercel/analytics/react';
import { Toaster } from 'sonner';
import MotionProvider from '@/components/MotionProvider';
import { QueryProvider } from '@/lib/queries/client';
import { en } from '@/lib/i18n/en';
import I18nProvider from '@/lib/i18n/I18nProvider';
import PreviewBanner from '@/components/PreviewBanner';
import './globals.css';

const instrumentSerif = Instrument_Serif({
  weight: '400',
  subsets: ['latin'],
  variable: '--font-display',
  display: 'swap',
});

// Every page is rendered per request so Next can put the CSP nonce (set in
// middleware.ts) on its scripts; a statically prerendered page has none, and an
// enforced policy would block its scripts.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: en['app.title'],
  description: en['app.description'],
  openGraph: {
    title: en['app.title'],
    description: en['app.description'],
    siteName: 'Quittance',
    locale: 'en_US',
    type: 'website',
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" dir="ltr" className={`${GeistSans.variable} ${instrumentSerif.variable}`}>
      <body className={`${GeistSans.className} antialiased`}>
        <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-[70] focus:bg-white focus:px-4 focus:py-2">
          {t('ui.skip.to.content.0a4470')}
        </a>
        <PreviewBanner />
        <Toaster position="top-right" richColors />
        <I18nProvider><MotionProvider><QueryProvider>{children}</QueryProvider></MotionProvider></I18nProvider>
        <Analytics />
      </body>
    </html>
  );
}
