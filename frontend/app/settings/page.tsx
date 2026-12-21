'use client';

import Link from 'next/link';
import { Suspense, useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import WalletConnect from '@/components/WalletConnect';
import {
  authenticateSeller, loadSellerSettings, saveSellerSettings, sellerAssetId, sellerSettingsError,
  type SellerProfile, type SellerSettings,
} from '@/lib/sellerSettings';

const sections = ['Profile', 'Assets', 'Defaults'] as const;

function Settings() {
  const params = useSearchParams();
  const section = sections.find(item => item.toLowerCase() === params.get('section')) ?? 'Profile';
  const [wallet, setWallet] = useState<string | null>(null);
  const [settings, setSettings] = useState<SellerSettings | null>(null);
  const [profile, setProfile] = useState<SellerProfile | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [acceptedText, setAcceptedText] = useState('');
  const [defaultText, setDefaultText] = useState('XLM');

  function showSettings(result: SellerSettings | null) {
    setSettings(result);
    setProfile(result?.profile ?? null);
    setAcceptedText(result?.profile.acceptedAssets.map(sellerAssetId).join('\n') ?? '');
    setDefaultText(result?.profile.defaultAsset ? sellerAssetId(result.profile.defaultAsset) : 'XLM');
  }

  function parseAsset(text: string) {
    const parts = text.trim().split(':');
    if (parts.length > 2) throw new Error('Enter a Stellar asset as XLM or CODE:ISSUER.');
    const [code, issuer] = parts;
    return { code, issuer: issuer || undefined };
  }

  useEffect(() => {
    setProfile(null);
    setSettings(null);
    setStatus('');
    if (!wallet) return;
    let current = true;
    void loadSellerSettings(wallet).then(result => {
      if (current) {
        showSettings(result);
      }
    }).catch(error => { if (current) setStatus(sellerSettingsError(error)); });
    return () => { current = false; };
  }, [wallet]);

  async function signIn() {
    if (!wallet) return;
    setBusy(true);
    setStatus('');
    try {
      await authenticateSeller(wallet);
      const result = await loadSellerSettings(wallet);
      showSettings(result);
    } catch (error) {
      setStatus(sellerSettingsError(error));
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!wallet || !profile) return;
    setBusy(true);
    setStatus('');
    try {
      const result = await saveSellerSettings(wallet, {
        ...profile,
        defaultAsset: parseAsset(defaultText),
        acceptedAssets: acceptedText.split(/\r?\n/).filter(line => line.trim()).map(parseAsset),
      });
      showSettings(result);
      setStatus('Settings saved.');
    } catch (error) {
      setStatus(sellerSettingsError(error));
    } finally {
      setBusy(false);
    }
  }

  function update<K extends keyof SellerProfile>(key: K, value: SellerProfile[K]) {
    setProfile(previous => previous ? { ...previous, [key]: value } : null);
  }

  return (
    <main className="mx-auto max-w-3xl px-5 py-10">
      <Link href="/" className="text-sm underline">Quittance</Link>
      <h1 className="mb-5 mt-2 text-3xl font-bold">Seller settings</h1>
      <WalletConnect onConnect={setWallet} />
      <nav aria-label="Settings" className="my-5 flex gap-5 border-b pb-3">
        {sections.map(item => (
          <Link key={item} aria-current={item === section ? 'page' : undefined}
            className={item === section ? 'font-semibold underline' : 'text-gray-600'}
            href={`/settings?section=${item.toLowerCase()}`}>{item}</Link>
        ))}
      </nav>
      {wallet && !profile && <button className="btn btn-primary" onClick={signIn} disabled={busy}>
        {busy ? 'Verifying…' : 'Verify wallet'}
      </button>}
      {wallet && profile && <form className="grid gap-4" onSubmit={save}>
        {section === 'Profile' && <>
          <label className="grid gap-1">Display name
            <input className="input" maxLength={80} value={profile.displayName} onChange={e => update('displayName', e.target.value)} />
          </label>
          <label className="grid gap-1">Contact email
            <input className="input" type="email" value={profile.contactEmail ?? ''} onChange={e => update('contactEmail', e.target.value || null)} />
          </label>
          <label>
            <input type="checkbox" checked={profile.receiptEmail} onChange={e => update('receiptEmail', e.target.checked)} /> Receive receipts by email
          </label>
        </>}
        {section === 'Assets' && <>
          <label className="grid gap-1">Accepted assets
            <textarea className="input font-mono" rows={5} value={acceptedText}
              onChange={e => setAcceptedText(e.target.value)} />
          </label>
          <p className="text-sm text-gray-600">Enter one asset per line as XLM or CODE:ISSUER. An empty list accepts any asset.</p>
          <ul className="text-sm break-all">
            {settings?.assets.map(asset => <li key={sellerAssetId(asset)}>
              {sellerAssetId(asset)} · {asset.hasTrustline ? 'Ready to receive' : 'Trustline unavailable'}
            </li>)}
          </ul>
        </>}
        {section === 'Defaults' && <>
          <label className="grid gap-1">Default asset (XLM or CODE:ISSUER)
            <input className="input font-mono" value={defaultText} onChange={e => setDefaultText(e.target.value)} />
          </label>
          <label className="grid gap-1">Expiry in days
            <input className="input" type="number" min={1} max={365} value={profile.defaultExpiryDays}
              onChange={e => update('defaultExpiryDays', Number(e.target.value))} required />
          </label>
          <label className="grid gap-1">Preferred muxed address
            <input className="input font-mono" maxLength={69} value={profile.preferredMuxedAddress ?? ''}
              onChange={e => update('preferredMuxedAddress', e.target.value || null)} />
          </label>
        </>}
        <button className="btn btn-primary justify-self-start" disabled={busy}>Save settings</button>
      </form>}
      {status && <p className="mt-4 text-sm" role="status">{status}</p>}
    </main>
  );
}

export default function SettingsPage() {
  return <Suspense fallback={<main className="p-10">Loading seller settings…</main>}><Settings /></Suspense>;
}
