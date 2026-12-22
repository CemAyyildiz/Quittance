import { Keypair, StrKey } from '@stellar/stellar-sdk';

const STORAGE_KEY = 'quittance.localWallet';

export function configuredStellarNetwork(value?: string): 'TESTNET' | 'PUBLIC' | 'LOCAL' {
  switch (value?.trim().toUpperCase()) {
    case 'PUBLIC': return 'PUBLIC';
    case 'LOCAL':
      if (process.env.NODE_ENV === 'production') throw new Error('NEXT_PUBLIC_STELLAR_NETWORK=LOCAL requires development');
      return 'LOCAL';
    case 'TESTNET':
    case '':
    case undefined: return 'TESTNET';
    default: throw new Error('NEXT_PUBLIC_STELLAR_NETWORK must be TESTNET, PUBLIC, or LOCAL');
  }
}

export function localWalletAvailable(): boolean {
  return process.env.NODE_ENV !== 'production' &&
    process.env.NEXT_PUBLIC_DEV_WALLET === 'true' &&
    process.env.NEXT_PUBLIC_STELLAR_NETWORK?.trim().toUpperCase() === 'LOCAL' &&
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
}

export function setLocalWallet(value: string): void {
  if (!localWalletAvailable()) throw new Error('Development wallet is disabled');
  const secret = value.trim();
  if (!StrKey.isValidEd25519SecretSeed(secret)) throw new Error('Enter a valid seed from make dev-seed');
  window.sessionStorage.setItem(STORAGE_KEY, secret);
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
