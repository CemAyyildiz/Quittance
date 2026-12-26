/**
 * Payer sign-in for the receipts page: the wallet signs the same challenge
 * as seller sign-in, exchanged at /api/auth/payer-token for a token that only
 * reads this account's receipts. It is kept apart from the seller session and
 * sent only by `payerApi` (lib/api.ts).
 */
import axios from 'axios';
import { getPublicConfig } from './config';
import { isMockEnabled } from './api-config';
import { signAuthChallenge } from './seller-session';

export interface PayerSession {
  account: string;
  token: string;
  /** Expiry as Unix seconds. */
  expiresAt: number;
}

const STORAGE_KEY = 'quittance:payer-session';
const EXPIRY_MARGIN_MS = 5_000;

/** Error codes the backend uses when a receipts route rejects the token. */
export const PAYER_SESSION_ERROR_CODES: ReadonlySet<string> = new Set([
  'SESSION_REQUIRED',
  'INVALID_SESSION',
  'EXPIRED_SESSION',
]);

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** The live payer session, for `account` when given. */
export function readPayerSession(account?: string | null): PayerSession | null {
  try {
    const value = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? 'null') as Partial<PayerSession> | null;
    if (
      typeof value?.account !== 'string' || typeof value.token !== 'string' ||
      typeof value.expiresAt !== 'number' || value.expiresAt * 1000 - EXPIRY_MARGIN_MS <= Date.now() ||
      (account != null && value.account !== account)
    ) {
      return null;
    }
    return { account: value.account, token: value.token, expiresAt: value.expiresAt };
  } catch {
    return null;
  }
}

export function getPayerToken(): string | null {
  return readPayerSession()?.token ?? null;
}

export function clearPayerSession(): void {
  try {
    storage()?.removeItem(STORAGE_KEY);
  } catch {
    // Nothing stored.
  }
}

export function isPayerSessionError(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: { code?: unknown } } })?.response;
  return (
    response?.status === 401 &&
    typeof response.data?.code === 'string' &&
    PAYER_SESSION_ERROR_CODES.has(response.data.code)
  );
}

/** Sign in `account` as a payer, reusing a live token for it. */
export async function signInPayer(account: string): Promise<PayerSession> {
  const existing = readPayerSession(account);
  if (existing) return existing;
  let session: PayerSession;
  if (isMockEnabled()) {
    session = { account, token: 'mock-payer-token', expiresAt: Math.floor(Date.now() / 1000) + 900 };
  } else {
    const signed = await signAuthChallenge(account);
    const client = axios.create({ baseURL: getPublicConfig().apiUrl });
    const exchanged = await client.post<{ token: string; expiresAt: number }>('/auth/payer-token', {
      transaction: signed,
    });
    session = { account, token: exchanged.data.token, expiresAt: exchanged.data.expiresAt };
  }
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Without storage the token lasts for this call only.
  }
  return session;
}
