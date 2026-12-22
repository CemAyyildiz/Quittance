/**
 * Minimum wallet session for the payer receipts page.
 *
 * Full seller sign-in (#1205) is still open. Receipts only need a token for
 * the connected account, stored in memory and sessionStorage.
 */
import axios from 'axios';
import { signTransaction } from '@stellar/freighter-api';
import { isMockEnabled } from './api-config';
import { NETWORK_PASSPHRASE, getWalletNetwork, getConfiguredNetwork } from './stellar';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001/api';
const SESSION_PREFIX = 'quittance.wallet-session.';

let memoryToken: { account: string; token: string; expiresAt: number } | null = null;
let inFlight: Promise<string> | null = null;

function storageKey(account: string): string {
  return `${SESSION_PREFIX}${account}`;
}

function readStored(account: string): { token: string; expiresAt: number } | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(storageKey(account));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { token?: string; expiresAt?: number };
    if (!parsed.token || !parsed.expiresAt) return null;
    return { token: parsed.token, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

function writeStored(account: string, token: string, expiresAt: number): void {
  memoryToken = { account, token, expiresAt };
  if (typeof window === 'undefined') return;
  window.sessionStorage.setItem(
    storageKey(account),
    JSON.stringify({ token, expiresAt }),
  );
}

export function clearWalletSession(account?: string): void {
  if (account && memoryToken?.account === account) {
    memoryToken = null;
  } else if (!account) {
    memoryToken = null;
  }
  if (typeof window === 'undefined') return;
  if (account) {
    window.sessionStorage.removeItem(storageKey(account));
    return;
  }
  const keys: string[] = [];
  for (let i = 0; i < window.sessionStorage.length; i += 1) {
    const key = window.sessionStorage.key(i);
    if (key?.startsWith(SESSION_PREFIX)) keys.push(key);
  }
  keys.forEach((key) => window.sessionStorage.removeItem(key));
}

export function getWalletSessionToken(account: string): string | null {
  const now = Math.floor(Date.now() / 1000);
  if (memoryToken?.account === account && memoryToken.expiresAt > now) {
    return memoryToken.token;
  }
  const stored = readStored(account);
  if (stored && stored.expiresAt > now) {
    memoryToken = { account, token: stored.token, expiresAt: stored.expiresAt };
    return stored.token;
  }
  if (stored) clearWalletSession(account);
  return null;
}

async function requestChallenge(account: string) {
  const response = await axios.get(`${API_URL}/auth/challenge`, {
    params: { account },
  });
  return response.data as { transaction: string; network_passphrase: string };
}

async function exchangeToken(transaction: string) {
  const response = await axios.post(`${API_URL}/auth/token`, { transaction });
  return response.data as { token: string; expiresAt: number };
}

export async function signInWallet(account: string): Promise<string> {
  const existing = getWalletSessionToken(account);
  if (existing) return existing;
  if (inFlight) return inFlight;

  inFlight = (async () => {
    if (isMockEnabled()) {
      const expiresAt = Math.floor(Date.now() / 1000) + 900;
      writeStored(account, `mock.${account}`, expiresAt);
      return `mock.${account}`;
    }

    const walletNetwork = await getWalletNetwork();
    if (walletNetwork !== 'UNKNOWN' && walletNetwork !== getConfiguredNetwork()) {
      throw new Error('Wallet network does not match this app');
    }

    const challenge = await requestChallenge(account);
    const signed = await signTransaction(challenge.transaction, {
      networkPassphrase: challenge.network_passphrase || NETWORK_PASSPHRASE,
    });
    if (!signed || typeof signed !== 'string') {
      throw new Error('Wallet signature was rejected');
    }
    const session = await exchangeToken(signed);
    writeStored(account, session.token, session.expiresAt);
    return session.token;
  })();

  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}
