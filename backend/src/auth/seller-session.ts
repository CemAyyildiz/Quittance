/**
 * Minimum seller session used until wallet-signed sessions land on main.
 * Tokens are HMAC-signed and bind a Stellar account to an expiry.
 */
import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';

const TOKEN_PREFIX = 'v1';
const DEFAULT_LIFETIME_SECONDS = 60 * 60;

let processSecret: string | undefined;

function sessionSecret(): string {
  const configured = process.env.AUTH_TOKEN_SECRET;
  if (configured && configured.length >= 32) return configured;
  if (process.env.NODE_ENV === 'test') {
    return 'local-test-only-session-secret-not-for-deployment';
  }
  if (!processSecret) {
    processSecret = randomBytes(32).toString('hex');
  }
  return processSecret;
}

function sign(payload: string): string {
  return createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
}

export class SellerSessionError extends Error {
  constructor(readonly code: 'SESSION_REQUIRED' | 'INVALID_SESSION' | 'EXPIRED_SESSION') {
    super(code);
  }
}

/** Issue a compact session token for a Stellar account. */
export function issueSellerSession(
  account: string,
  lifetimeSeconds = DEFAULT_LIFETIME_SECONDS,
  now = Math.floor(Date.now() / 1000),
): { token: string; expiresAt: number } {
  if (!StrKey.isValidEd25519PublicKey(account)) {
    throw new Error('Invalid seller account');
  }
  const expiresAt = now + lifetimeSeconds;
  const payload = `${TOKEN_PREFIX}.${account}.${expiresAt}`;
  return { token: `${payload}.${sign(payload)}`, expiresAt };
}

/** Verify a session token and return the authenticated account. */
export function verifySellerSession(
  token: string,
  now = Math.floor(Date.now() / 1000),
): string {
  if (typeof token !== 'string' || token.length > 256) {
    throw new SellerSessionError('INVALID_SESSION');
  }
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== TOKEN_PREFIX) {
    throw new SellerSessionError('INVALID_SESSION');
  }
  const [, account, expiryText, signature] = parts;
  const expiresAt = Number(expiryText);
  if (!StrKey.isValidEd25519PublicKey(account) || !Number.isSafeInteger(expiresAt)) {
    throw new SellerSessionError('INVALID_SESSION');
  }
  const payload = `${TOKEN_PREFIX}.${account}.${expiresAt}`;
  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new SellerSessionError('INVALID_SESSION');
  }
  if (expiresAt <= now) {
    throw new SellerSessionError('EXPIRED_SESSION');
  }
  return account;
}

export function readBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  return match?.[1];
}
