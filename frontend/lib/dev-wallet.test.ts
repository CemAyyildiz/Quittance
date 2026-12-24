import { afterEach, expect, it, vi } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { validatePublicConfig } from './publicConfig';
import { localWalletAvailable, readLocalWallet, setLocalWallet } from './dev-wallet';

afterEach(() => {
  vi.unstubAllEnvs();
  window.sessionStorage.clear();
});

it('requires an explicit local-only development wallet opt in', () => {
  vi.stubEnv('NEXT_PUBLIC_DEV_WALLET', 'true');
  vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'LOCAL');
  expect(localWalletAvailable()).toBe(true);
  expect(() => setLocalWallet('bad key')).toThrow('valid seed');
  const testKey = Keypair.random();
  setLocalWallet(testKey.secret());
  expect(readLocalWallet()?.publicKey()).toBe(testKey.publicKey());
  vi.stubEnv('NODE_ENV', 'production');
  expect(localWalletAvailable()).toBe(false);
  expect(readLocalWallet()).toBeUndefined();
});

it('stays off without the opt in or on another network', () => {
  vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'LOCAL');
  expect(localWalletAvailable()).toBe(false);
  vi.stubEnv('NEXT_PUBLIC_DEV_WALLET', 'true');
  vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'TESTNET');
  expect(localWalletAvailable()).toBe(false);
});

it('accepts the LOCAL network only in development', () => {
  const dev = validatePublicConfig({ NODE_ENV: 'development', NEXT_PUBLIC_STELLAR_NETWORK: 'local' });
  expect(dev.errors).toEqual([]);
  expect(dev.config.network).toBe('LOCAL');
  expect(dev.config.horizonUrl).toBe('http://localhost:8000');
  const prod = validatePublicConfig({ NODE_ENV: 'production', NEXT_PUBLIC_STELLAR_NETWORK: 'LOCAL' });
  expect(prod.errors.some((error) => error.variable === 'NEXT_PUBLIC_STELLAR_NETWORK')).toBe(true);
  expect(prod.config.network).toBe('TESTNET');
  expect(prod.config.devWallet).toBe(false);
});
