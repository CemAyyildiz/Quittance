import type { RequestHandler } from 'express';
import {
  SellerTokenError, verifySellerTokenClaims, type AccessTokenClaims, type AuthConfig,
} from '../services/auth.service';
import { getSessionStore } from '../storage/session-store';

declare global {
  namespace Express {
    interface Request {
      sellerAccount?: string;
      sellerTokenId?: string;
    }
  }
}

/** `last_seen` is written at most this often per session. */
const TOUCH_INTERVAL_SECONDS = 60;

/**
 * The claims of a token whose signature, claims and stored session are all
 * valid. A logged-out, rotated or unknown session throws SESSION_REVOKED.
 */
export async function authenticateSellerToken(
  config: AuthConfig, token: string, options: { touch?: boolean } = {},
): Promise<AccessTokenClaims> {
  let claims: AccessTokenClaims;
  try {
    claims = verifySellerTokenClaims(config, token);
  } catch (error) {
    throw error instanceof SellerTokenError ? error : new SellerTokenError('INVALID_SESSION');
  }
  const store = await getSessionStore();
  const session = await store.getSession(claims.tokenId);
  if (!session || session.revoked || session.account !== claims.account) {
    throw new SellerTokenError('SESSION_REVOKED');
  }
  const now = Math.floor(Date.now() / 1000);
  if (options.touch && now - session.lastSeen >= TOUCH_INTERVAL_SECONDS) {
    if (!(await store.touchSession(claims.tokenId, now))) throw new SellerTokenError('SESSION_REVOKED');
  }
  return claims;
}

export function requireSellerSession(config: AuthConfig | undefined): RequestHandler {
  return (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!config) {
      res.status(503).json({ success: false, code: 'AUTH_UNAVAILABLE', error: 'Seller sign-in is not configured' });
      return;
    }
    const match = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '');
    if (!match) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ success: false, code: 'SESSION_REQUIRED', error: 'A seller session is required' });
      return;
    }
    authenticateSellerToken(config, match[1], { touch: true }).then((claims) => {
      req.sellerAccount = claims.account;
      req.sellerTokenId = claims.tokenId;
      next();
    }, (error) => {
      if (!(error instanceof SellerTokenError)) {
        next(error);
        return;
      }
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ success: false, code: error.code, error: 'The seller session is invalid or expired' });
    });
  };
}

export function optionalSellerSession(config: AuthConfig | undefined): RequestHandler {
  return (req, res, next) => {
    res.set('Cache-Control', 'private, no-store').vary('Authorization');
    const match = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '');
    if (!config || !match) {
      next();
      return;
    }
    authenticateSellerToken(config, match[1]).then((claims) => {
      req.sellerAccount = claims.account;
      req.sellerTokenId = claims.tokenId;
      next();
    }, () => {
      // Invalid credentials get the same public response as anonymous payers.
      next();
    });
  };
}
