import { afterEach, expect, it, vi } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { configuredStellarNetwork, localWalletAvailable, readLocalWallet, setLocalWallet } from './dev-wallet';

afterEach(() => {
  vi.unstubAllEnvs();
  window.sessionStorage.clear();
});

it('requires an explicit local-only development wallet opt in', () => {
  vi.stubEnv('NEXT_PUBLIC_DEV_WALLET', 'true');
  vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'LOCAL');
  expect(configuredStellarNetwork('local')).toBe('LOCAL');
  expect(localWalletAvailable()).toBe(true);
  expect(() => setLocalWallet('bad key')).toThrow('valid seed');
  const testKey = Keypair.random();
  setLocalWallet(testKey.secret());
  expect(readLocalWallet()?.publicKey()).toBe(testKey.publicKey());
  vi.stubEnv('NODE_ENV', 'production');
  expect(localWalletAvailable()).toBe(false);
  expect(readLocalWallet()).toBeUndefined();
  expect(() => configuredStellarNetwork('LOCAL')).toThrow('requires development');
});

it('rejects an unknown frontend network configuration', () => {
  expect(configuredStellarNetwork(undefined)).toBe('TESTNET');
  expect(configuredStellarNetwork(' PUBLIC ')).toBe('PUBLIC');
  expect(() => configuredStellarNetwork('bad')).toThrow('NEXT_PUBLIC_STELLAR_NETWORK');
});
