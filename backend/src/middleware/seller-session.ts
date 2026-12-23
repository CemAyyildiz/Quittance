import type { RequestHandler } from 'express';
import { SellerTokenError, verifySellerToken, type AuthConfig } from '../services/auth.service';

declare global {
  namespace Express {
    interface Request {
      sellerAccount?: string;
    }
  }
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
    try {
      req.sellerAccount = verifySellerToken(config, match[1]);
    } catch (error) {
      const code = error instanceof SellerTokenError ? error.code : 'INVALID_SESSION';
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ success: false, code, error: 'The seller session is invalid or expired' });
      return;
    }
    next();
  };
}

export function optionalSellerSession(config: AuthConfig | undefined): RequestHandler {
  return (req, res, next) => {
    res.set('Cache-Control', 'private, no-store').vary('Authorization');
    const match = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '');
    if (config && match) {
      try {
        req.sellerAccount = verifySellerToken(config, match[1]);
      } catch {
        // Invalid credentials get the same public response as anonymous payers.
      }
    }
    next();
  };
}
