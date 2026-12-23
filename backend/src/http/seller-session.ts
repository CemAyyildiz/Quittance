import crypto from 'node:crypto';
import type { Request } from 'express';
import { isValidPublicKey } from '../utils/public-key-guard';

/**
 * Seller session verifier.
 *
 * Authorization uses one identity source: the seller session token. This
 * module only verifies a token that is already signed. The challenge and
 * sign-in flow that issues tokens is out of scope.
 *
 * Token format: `v1.<base64url JSON payload>.<base64url HMAC-SHA256>`.
 * Payload: `{ sub: <seller public key>, exp: <unix ms> }`.
 */

const TOKEN_VERSION = 'v1';

export interface SellerSessionPayload {
  sub: string;
  exp: number;
}

function getSecret(explicit?: string): string | null {
  return explicit || process.env.SELLER_SESSION_SECRET || process.env.SESSION_SECRET || null;
}

function sign(data: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

/** Build a signed seller session token. Used by tests and a future sign-in flow. */
export function createSellerSessionToken(
  sellerPublicKey: string,
  options: { secret?: string; expiresInMs?: number; now?: number } = {},
): string {
  const secret = getSecret(options.secret);
  if (!secret) {
    throw new Error('SELLER_SESSION_SECRET is not configured');
  }
  const now = options.now ?? Date.now();
  const payload: SellerSessionPayload = {
    sub: sellerPublicKey,
    exp: now + (options.expiresInMs ?? 60 * 60 * 1000),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const data = `${TOKEN_VERSION}.${encoded}`;
  return `${data}.${sign(data, secret)}`;
}

/** Return the seller public key for a valid, unexpired token, or null. */
export function verifySellerSessionToken(token: unknown, now: number = Date.now()): string | null {
  if (typeof token !== 'string' || token.length === 0) {
    return null;
  }
  const secret = getSecret();
  if (!secret) {
    return null;
  }

  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) {
    return null;
  }

  const [version, encoded, signature] = parts;
  const expected = sign(`${version}.${encoded}`, secret);
  const givenBytes = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  if (
    givenBytes.length !== expectedBytes.length ||
    !crypto.timingSafeEqual(givenBytes, expectedBytes)
  ) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<SellerSessionPayload>;
    if (typeof payload.sub !== 'string' || !isValidPublicKey(payload.sub)) {
      return null;
    }
    if (typeof payload.exp !== 'number' || payload.exp <= now) {
      return null;
    }
    return payload.sub;
  } catch {
    return null;
  }
}

function readToken(req: Request): string | null {
  const header = req.header('authorization');
  if (typeof header === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match) {
      return match[1].trim();
    }
  }
  const sessionHeader = req.header('x-seller-session');
  return typeof sessionHeader === 'string' && sessionHeader.trim() !== ''
    ? sessionHeader.trim()
    : null;
}

/** Resolve the verified seller public key for this request, or null. */
export function verifySellerSession(req: Request): string | null {
  return verifySellerSessionToken(readToken(req));
}
