import { Router, type Request, type Response } from 'express';
import { rateLimitStub } from '../middleware/rate-limit-stub';
import { requireSellerSession } from '../middleware/seller-session';
import {
  AuthError,
  exchangeChallengeForToken,
  getAuthConfig,
  issueChallenge,
} from '../services/auth.service';

function sendAuthError(res: Response, error: unknown): void {
  if (error instanceof AuthError) {
    res.status(error.status).json({
      success: false,
      code: error.code,
      error: error.message,
      ...error.details,
    });
    return;
  }
  res.status(500).json({ success: false, code: 'AUTH_FAILED', error: 'Authentication failed' });
}

export function createSellerAuthRouter() {
  const router = Router();
  const limiter = rateLimitStub({ maxRequests: 20 });

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  router.get('/challenge', limiter, (req: Request, res: Response) => {
    const config = getAuthConfig();
    if (!config) {
      return res.status(503).json({ success: false, code: 'AUTH_UNAVAILABLE' });
    }

    try {
      const account = req.query.account;
      const transaction = issueChallenge(config, typeof account === 'string' ? account : '');
      return res.json({
        success: true,
        transaction,
        network_passphrase: config.network,
      });
    } catch (error) {
      sendAuthError(res, error);
      return undefined;
    }
  });

  router.post('/token', limiter, async (req: Request, res: Response) => {
    const config = getAuthConfig();
    if (!config) {
      return res.status(503).json({ success: false, code: 'AUTH_UNAVAILABLE' });
    }

    const transaction = req.body?.transaction;
    if (typeof transaction !== 'string' || transaction.length === 0 || transaction.length > 8192) {
      return res.status(400).json({ success: false, code: 'INVALID_CHALLENGE' });
    }

    try {
      const session = await exchangeChallengeForToken(config, transaction);
      return res.json({
        success: true,
        token: session.token,
        expiresAt: session.expiresAt,
        account: session.account,
        signers: session.signers,
      });
    } catch (error) {
      sendAuthError(res, error);
      return undefined;
    }
  });

  router.get('/session', requireSellerSession, (req: Request, res: Response) => {
    res.json({
      success: true,
      account: req.sellerAccount,
      signers: req.sellerSigners ?? [],
    });
  });

  return router;
}
