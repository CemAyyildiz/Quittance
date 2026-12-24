import { Keypair, StrKey } from '@stellar/stellar-sdk';

import { getPublicConfig } from './config';

const STORAGE_KEY = 'quittance.localWallet';

/**
 * The seed-based development wallet for the Compose stack. It exists only in
 * `next dev` with NEXT_PUBLIC_STELLAR_NETWORK=LOCAL and
 * NEXT_PUBLIC_DEV_WALLET=true, on a loopback host.
 */
export function localWalletAvailable(): boolean {
  return getPublicConfig().devWallet &&
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
}

export function setLocalWallet(value: string): void {
  if (!localWalletAvailable()) throw new Error('Development wallet is disabled');
  const secret = value.trim();
  if (!StrKey.isValidEd25519SecretSeed(secret)) throw new Error('Enter a valid seed from make dev-seed');
  window.sessionStorage.setItem(STORAGE_KEY, secret);
}

export function clearLocalWallet(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // A browser can disable session storage.
  }
}

export function readLocalWallet(): Keypair | undefined {
  if (!localWalletAvailable()) return;
  try {
    const secret = window.sessionStorage.getItem(STORAGE_KEY);
    if (secret && StrKey.isValidEd25519SecretSeed(secret)) return Keypair.fromSecret(secret);
  } catch {
    // A browser can disable session storage.
  }
}
