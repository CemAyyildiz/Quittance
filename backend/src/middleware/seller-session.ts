import type { RequestHandler } from 'express';
import {
  SellerTokenError,
  verifySellerToken,
  type AuthConfig,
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

export function requireSellerSession(config: AuthConfig | undefined): RequestHandler {
  return (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!config) {
      res.status(503).json({ code: 'AUTH_UNAVAILABLE' });
      return;
    }
    const match = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '');
    if (!match) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ code: 'SESSION_REQUIRED' });
      return;
    }

    void (async () => {
      try {
        const claims = verifySellerToken(config, match[1]);
        const store = await getSessionStore();
        const session = await store.getSession(claims.tokenId);
        const now = Math.floor(Date.now() / 1000);
        if (!session || session.revoked || session.account !== claims.account) {
          res.status(401).set('WWW-Authenticate', 'Bearer').json({ code: 'SESSION_REVOKED' });
          return;
        }
        const touched = await store.touchSession(claims.tokenId, now);
        if (!touched) {
          res.status(401).set('WWW-Authenticate', 'Bearer').json({ code: 'SESSION_REVOKED' });
          return;
        }
        req.sellerAccount = claims.account;
        req.sellerTokenId = claims.tokenId;
        next();
      } catch (error) {
        const code = error instanceof SellerTokenError ? error.code : 'INVALID_SESSION';
        res.status(401).set('WWW-Authenticate', 'Bearer').json({ code });
      }
    })().catch(next);
  };
}
