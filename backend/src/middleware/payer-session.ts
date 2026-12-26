import type { RequestHandler } from 'express';
import { SellerTokenError, verifyPayerToken, type AuthConfig } from '../services/auth.service';

declare global {
  namespace Express {
    interface Request {
      payerAccount?: string;
    }
  }
}

/**
 * A payer token (audience `payer`) for the receipts routes. Seller tokens
 * are rejected here, and payer tokens are rejected on seller routes.
 */
export function requirePayerSession(config: AuthConfig | undefined): RequestHandler {
  return (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!config) {
      res.status(503).json({ success: false, code: 'AUTH_UNAVAILABLE', error: 'Wallet sign-in is not configured' });
      return;
    }
    const match = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '');
    if (!match) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ success: false, code: 'SESSION_REQUIRED', error: 'A payer session is required' });
      return;
    }
    try {
      req.payerAccount = verifyPayerToken(config, match[1]);
    } catch (error) {
      const code = error instanceof SellerTokenError ? error.code : 'INVALID_SESSION';
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ success: false, code, error: 'The payer session is invalid or expired' });
      return;
    }
    next();
  };
}
