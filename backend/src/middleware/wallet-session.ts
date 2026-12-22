import type { RequestHandler } from 'express';
import {
  verifyWalletToken,
  WalletSessionError,
  type AuthConfig,
} from '../services/wallet-session';

declare global {
  namespace Express {
    interface Request {
      walletAccount?: string;
    }
  }
}

export function requireWalletSession(config: AuthConfig | undefined): RequestHandler {
  return (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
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
      req.walletAccount = verifyWalletToken(config, match[1]);
    } catch (error) {
      const code = error instanceof WalletSessionError ? error.code : 'INVALID_SESSION';
      res.status(401).set('WWW-Authenticate', 'Bearer').json({
        success: false,
        code,
      });
      return;
    }
    next();
  };
}
