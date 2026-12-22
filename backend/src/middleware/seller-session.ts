import type { RequestHandler } from 'express';
import {
  SellerTokenError,
  getAuthConfig,
  verifySellerToken,
} from '../services/auth.service';

declare global {
  namespace Express {
    interface Request {
      sellerAccount?: string;
      sellerSigners?: string[];
    }
  }
}

/**
 * Require a seller session token and expose the authenticated account plus
 * the signer keys that met the account threshold.
 */
export const requireSellerSession: RequestHandler = (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  const config = getAuthConfig();
  if (!config) {
    res.status(503).json({ success: false, code: 'AUTH_UNAVAILABLE' });
    return;
  }

  const match = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '');
  if (!match) {
    res.status(401).set('WWW-Authenticate', 'Bearer').json({
      success: false,
      code: 'SESSION_REQUIRED',
    });
    return;
  }

  try {
    const session = verifySellerToken(config, match[1]);
    req.sellerAccount = session.account;
    req.sellerSigners = session.signers;
  } catch (error) {
    const code = error instanceof SellerTokenError ? error.code : 'INVALID_SESSION';
    res.status(401).set('WWW-Authenticate', 'Bearer').json({ success: false, code });
    return;
  }

  next();
};
