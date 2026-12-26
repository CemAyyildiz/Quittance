'use client';

import { t } from '@/lib/i18n/format';

import Link from 'next/link';
import { Suspense, useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import WalletConnect from '@/components/WalletConnect';
import { useWalletAddress } from '@/lib/store';
import SellerSignIn from '@/components/SellerSignIn';
import { useSellerSession } from '@/lib/seller-session';
import {
  EMPTY_SELLER_PROFILE,
  loadSellerSettings,
  saveSellerSettings,
  sellerAssetId,
  sellerSettingsError,
  type SellerProfile,
  type SellerSettings,
} from '@/lib/sellerSettings';

type Section = 'profile' | 'assets' | 'defaults';

const SECTIONS: Section[] = ['profile', 'assets', 'defaults'];

function sectionLabel(section: Section): string {
  if (section === 'assets') return t('settings.section.assets');
  if (section === 'defaults') return t('settings.section.defaults');
  return t('settings.section.profile');
}

function parseAsset(text: string) {
  const parts = text.trim().split(':');
  if (parts.length > 2) throw new Error(t('settings.invalidAsset'));
  const [code, issuer] = parts;
  return { code, issuer: issuer || undefined };
}

function Settings() {
  const params = useSearchParams();
  const section = SECTIONS.find((item) => item === params.get('section')) ?? 'profile';
  // The connected wallet comes from the single wallet store (#1264), so an
  // extension account switch reloads that account's settings instead.
  const wallet = useWalletAddress();
  const [settings, setSettings] = useState<SellerSettings | null>(null);
  const [profile, setProfile] = useState<SellerProfile | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [acceptedText, setAcceptedText] = useState('');
  const [defaultText, setDefaultText] = useState('XLM');
  // Settings are read and saved with the dashboard's seller session.
  const { session, signedIn, signingIn, signInFailed, signIn } = useSellerSession(wallet);
  const sessionToken = session?.token;

  function showSettings(result: SellerSettings) {
    setSettings(result);
    setProfile(result.profile);
    setAcceptedText(result.profile.acceptedAssets.map(sellerAssetId).join('\n'));
    setDefaultText(sellerAssetId(result.profile.defaultAsset));
  }

  useEffect(() => {
    setProfile(null);
    setSettings(null);
    setStatus('');
    if (!wallet || !signedIn) return;
    let current = true;
    void loadSellerSettings(wallet)
      .then((result) => {
        if (current) showSettings(result ?? { profile: EMPTY_SELLER_PROFILE, hasProfile: false, assets: [] });
      })
      .catch((error) => {
        if (current) setStatus(sellerSettingsError(error));
      });
    return () => {
      current = false;
    };
  }, [wallet, signedIn, sessionToken]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!wallet || !profile) return;
    setBusy(true);
    setStatus('');
    try {
      const result = await saveSellerSettings(wallet, {
        ...profile,
        defaultAsset: parseAsset(defaultText),
        acceptedAssets: acceptedText.split(/\r?\n/).filter((line) => line.trim()).map(parseAsset),
      });
      showSettings(result);
      setStatus(t('settings.saved'));
    } catch (error) {
      setStatus(sellerSettingsError(error));
    } finally {
      setBusy(false);
    }
  }

  function update<K extends keyof SellerProfile>(key: K, value: SellerProfile[K]) {
    setProfile((previous) => (previous ? { ...previous, [key]: value } : null));
  }

  return (
    <main className="mx-auto max-w-3xl px-5 py-10">
      <Link href="/" className="text-sm underline">{t('ui.quittance.4488b8')}</Link>
      <h1 className="mb-5 mt-2 text-3xl font-bold">{t('settings.title')}</h1>
      <WalletConnect />
      <nav aria-label={t('settings.nav')} className="my-5 flex gap-5 border-b pb-3">
        {SECTIONS.map((item) => (
          <Link
            key={item}
            aria-current={item === section ? 'page' : undefined}
            className={item === section ? 'font-semibold underline' : 'text-gray-600'}
            href={`/settings?section=${item}`}
          >
            {sectionLabel(item)}
          </Link>
        ))}
      </nav>
      {wallet && !signedIn && (
        <SellerSignIn onSignIn={() => void signIn()} signingIn={signingIn} failed={signInFailed} />
      )}
      {wallet && signedIn && profile && (
        <form className="grid gap-4" onSubmit={save}>
          {section === 'profile' && (
            <>
              <label className="grid gap-1">
                {t('settings.displayName')}
                <input
                  className="input"
                  maxLength={80}
                  value={profile.displayName}
                  onChange={(e) => update('displayName', e.target.value)}
                />
              </label>
              <label className="grid gap-1">
                {t('settings.contactEmail')}
                <input
                  className="input"
                  type="email"
                  value={profile.contactEmail ?? ''}
                  onChange={(e) => update('contactEmail', e.target.value || null)}
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={profile.receiptEmail}
                  onChange={(e) => update('receiptEmail', e.target.checked)}
                />{' '}
                {t('settings.receiptEmail')}
              </label>
            </>
          )}
          {section === 'assets' && (
            <>
              <label className="grid gap-1">
                {t('settings.acceptedAssets')}
                <textarea
                  className="input font-mono"
                  rows={5}
                  value={acceptedText}
                  onChange={(e) => setAcceptedText(e.target.value)}
                />
              </label>
              <p className="text-sm text-gray-600">{t('settings.acceptedAssetsHelp')}</p>
              <ul className="text-sm break-all">
                {settings?.assets.map((asset) => (
                  <li key={sellerAssetId(asset)}>
                    {sellerAssetId(asset)} · {asset.hasTrustline ? t('settings.assetReady') : t('settings.assetNoTrustline')}
                  </li>
                ))}
              </ul>
            </>
          )}
          {section === 'defaults' && (
            <>
              <label className="grid gap-1">
                {t('settings.defaultAsset')}
                <input className="input font-mono" value={defaultText} onChange={(e) => setDefaultText(e.target.value)} />
              </label>
              <label className="grid gap-1">
                {t('settings.expiryDays')}
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={365}
                  value={profile.defaultExpiryDays}
                  onChange={(e) => update('defaultExpiryDays', Number(e.target.value))}
                  required
                />
              </label>
              <label className="grid gap-1">
                {t('settings.muxedAddress')}
                <input
                  className="input font-mono"
                  maxLength={69}
                  value={profile.preferredMuxedAddress ?? ''}
                  onChange={(e) => update('preferredMuxedAddress', e.target.value || null)}
                />
              </label>
            </>
          )}
          <button className="btn btn-primary justify-self-start" disabled={busy}>
            {t('settings.save')}
          </button>
        </form>
      )}
      {status && (
        <p className="mt-4 text-sm" role="status">
          {status}
        </p>
      )}
    </main>
  );
}

export default function SettingsPage() {
  return (
    <Suspense fallback={<main className="p-10">{t('settings.loading')}</main>}>
      <Settings />
    </Suspense>
  );
}
