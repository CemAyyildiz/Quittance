/**
 * Seller sign-in (issue #1284): the connected wallet signs a challenge from
 * /api/auth/challenge, the backend exchanges it for a short-lived session
 * token, and seller API calls send that token as `Authorization: Bearer`.
 *
 * The session lives in sessionStorage (one tab, gone when the tab closes)
 * and is cleared when the wallet changes or disconnects, when it expires,
 * and when the backend rejects it.
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import axios from 'axios';
import { Networks, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { getPublicConfig } from './config';
import { isMockEnabled } from './api-config';
import { readLocalWallet } from './dev-wallet';
import { getActiveWalletAdapter } from './wallet/registry';

export interface SellerSession {
  /** The seller account (G...) the token was issued for. */
  account: string;
  token: string;
  /** Expiry as Unix seconds, as returned by POST /api/auth/token. */
  expiresAt: number;
}

const STORAGE_KEY = 'quittance:seller-session';
/** Treat a session as expired slightly early so a request never races it. */
const EXPIRY_MARGIN_MS = 5_000;

/** Error codes the backend uses when a seller route rejects the session. */
export const SELLER_SESSION_ERROR_CODES: ReadonlySet<string> = new Set([
  'SESSION_REQUIRED',
  'INVALID_SESSION',
  'EXPIRED_SESSION',
  'SESSION_REVOKED',
]);

const listeners = new Set<() => void>();

function notify() {
  for (const listener of [...listeners]) listener();
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function readRaw(): string | null {
  try {
    return storage()?.getItem(STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

function parseSession(raw: string | null): SellerSession | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<SellerSession>;
    if (
      typeof value?.account === 'string' &&
      typeof value.token === 'string' &&
      typeof value.expiresAt === 'number'
    ) {
      return { account: value.account, token: value.token, expiresAt: value.expiresAt };
    }
  } catch {
    // A malformed entry is treated as no session.
  }
  return null;
}

function isLive(session: SellerSession, now = Date.now()): boolean {
  return session.expiresAt * 1000 - EXPIRY_MARGIN_MS > now;
}

/** The stored session if it is still valid (and, when given, for `account`). */
export function readSellerSession(account?: string | null): SellerSession | null {
  const session = parseSession(readRaw());
  if (!session || !isLive(session)) return null;
  if (account !== undefined && session.account !== account) return null;
  return session;
}

/** The bearer token for seller calls, or null without a valid session. */
export function getSellerToken(): string | null {
  return readSellerSession()?.token ?? null;
}

export function saveSellerSession(session: SellerSession): void {
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Without storage the session cannot be kept; the next call asks again.
  }
  notify();
}

export function clearSellerSession(): void {
  if (readRaw() === null && readActingFor() === null) return;
  try {
    storage()?.removeItem(STORAGE_KEY);
    storage()?.removeItem(ACTING_FOR_KEY);
  } catch {
    // Nothing stored.
  }
  notify();
}

/**
 * The seller a delegate is acting for (issue #1209), sent as X-Acting-For on
 * seller calls. It belongs to the current session and is cleared with it.
 */
const ACTING_FOR_KEY = 'quittance:acting-for';

export function readActingFor(): string | null {
  try {
    return storage()?.getItem(ACTING_FOR_KEY) ?? null;
  } catch {
    return null;
  }
}

/** The seller to act for, or null for the signed-in account itself. */
export function getActingFor(): string | null {
  const session = readSellerSession();
  const actingFor = readActingFor();
  return session && actingFor && actingFor !== session.account ? actingFor : null;
}

export function setActingFor(account: string | null): void {
  try {
    if (account) storage()?.setItem(ACTING_FOR_KEY, account);
    else storage()?.removeItem(ACTING_FOR_KEY);
  } catch {
    // Without storage the choice lasts until the next render.
  }
  notify();
}

export function subscribeSellerSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True for a 401 whose code says the seller session is missing or no longer valid. */
export function isSellerSessionError(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: { code?: unknown } } })?.response;
  return (
    response?.status === 401 &&
    typeof response.data?.code === 'string' &&
    SELLER_SESSION_ERROR_CODES.has(response.data.code)
  );
}

function configuredPassphrase(): string {
  const { network } = getPublicConfig();
  return network === 'PUBLIC' ? Networks.PUBLIC : network === 'LOCAL' ? Networks.STANDALONE : Networks.TESTNET;
}

/**
 * Only a challenge is signed: sequence 0 and nothing but manageData
 * operations, the first one for this account. Such a transaction cannot be
 * submitted to the network or move funds.
 */
function assertChallenge(xdr: string, passphrase: string, account: string) {
  const transaction = TransactionBuilder.fromXDR(xdr, passphrase);
  if (
    !(transaction instanceof Transaction) ||
    transaction.sequence !== '0' ||
    transaction.operations.length === 0 ||
    transaction.operations.some((operation) => operation.type !== 'manageData') ||
    transaction.operations[0].source !== account
  ) {
    throw new Error('The sign-in challenge is not valid');
  }
}

/**
 * Fetch a challenge for `account` and have the wallet sign it. The signed
 * envelope is exchanged once, for a seller session or a payer token.
 */
export async function signAuthChallenge(account: string): Promise<string> {
  const client = axios.create({ baseURL: getPublicConfig().apiUrl });
  const passphrase = configuredPassphrase();
  const challenge = await client.get<{ transaction: string; network_passphrase: string }>(
    '/auth/challenge',
    { params: { account } },
  );
  const { transaction, network_passphrase: networkPassphrase } = challenge.data;
  if (networkPassphrase !== passphrase) {
    throw new Error('The sign-in challenge is for another network');
  }
  assertChallenge(transaction, passphrase, account);

  // The local development wallet is isolated from browser wallet adapters.
  const local = readLocalWallet();
  let signed: string;
  if (local) {
    if (local.publicKey() !== account) throw new Error('The local wallet does not own this account');
    const challengeTx = TransactionBuilder.fromXDR(transaction, passphrase);
    challengeTx.sign(local);
    signed = challengeTx.toXDR();
  } else {
    signed = await (await getActiveWalletAdapter()).signTransaction(transaction, {
      networkPassphrase: passphrase,
      address: account,
    });
  }
  return signed;
}

/**
 * Sign in `account`: fetch a challenge, have the wallet sign it, and keep
 * the session token the backend returns.
 */
export async function signInSeller(account: string): Promise<SellerSession> {
  const signed = await signAuthChallenge(account);
  const client = axios.create({ baseURL: getPublicConfig().apiUrl });
  const exchanged = await client.post<{ token: string; expiresAt: number }>('/auth/token', {
    transaction: signed,
  });
  const session: SellerSession = {
    account,
    token: exchanged.data.token,
    expiresAt: exchanged.data.expiresAt,
  };
  saveSellerSession(session);
  return session;
}

export interface SellerSessionState {
  /** The valid session for `account`, or null. */
  session: SellerSession | null;
  signedIn: boolean;
  signingIn: boolean;
  /** True after the last sign-in attempt failed. */
  signInFailed: boolean;
  signIn: () => Promise<boolean>;
}

/**
 * The seller session of the connected wallet. A stored session for another
 * account is cleared; an expired one is cleared when it runs out. The mock
 * API has no backend to sign in to, so it always counts as signed in.
 */
export function useSellerSession(account: string | null | undefined): SellerSessionState {
  const raw = useSyncExternalStore(subscribeSellerSession, readRaw, () => null);
  const [signingIn, setSigningIn] = useState(false);
  const [signInFailed, setSignInFailed] = useState(false);
  const stored = useMemo(() => parseSession(raw), [raw]);
  const mock = isMockEnabled();

  const session =
    stored && account && stored.account === account && isLive(stored) ? stored : null;

  useEffect(() => {
    if (stored && account && stored.account !== account) clearSellerSession();
  }, [stored, account]);

  useEffect(() => {
    if (!stored) return;
    const remaining = stored.expiresAt * 1000 - EXPIRY_MARGIN_MS - Date.now();
    if (remaining <= 0) {
      clearSellerSession();
      return;
    }
    // setTimeout takes a 32-bit delay; sessions last minutes, not weeks.
    const timer = setTimeout(clearSellerSession, Math.min(remaining, 2_147_000_000));
    return () => clearTimeout(timer);
  }, [stored]);

  useEffect(() => {
    setSignInFailed(false);
  }, [account]);

  const signIn = useCallback(async () => {
    if (!account) return false;
    setSigningIn(true);
    setSignInFailed(false);
    try {
      await signInSeller(account);
      return true;
    } catch (error) {
      console.error('Seller sign-in failed:', error);
      setSignInFailed(true);
      return false;
    } finally {
      setSigningIn(false);
    }
  }, [account]);

  if (mock) {
    return {
      session: account ? { account, token: '', expiresAt: Number.MAX_SAFE_INTEGER } : null,
      signedIn: Boolean(account),
      signingIn: false,
      signInFailed: false,
      signIn: async () => Boolean(account),
    };
  }

  return { session, signedIn: Boolean(session), signingIn, signInFailed, signIn };
}
