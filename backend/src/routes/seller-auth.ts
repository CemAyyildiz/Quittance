import { Router } from 'express';
import { StrKey } from '@stellar/stellar-sdk';
import { rateLimitStub } from '../middleware/rate-limit-stub';
import { registerMountedRoute } from './define-route';
import { getAuthChallenge, exchangeAuthToken, getAuthSession } from './definitions/auth';
import { requireSellerSession } from '../middleware/seller-session';
import { issueChallenge, issueSellerToken, verifyChallenge, type AuthConfig } from '../services/auth.service';

const MOUNT = '/api/auth';

const fail = (code: string, error: string) => ({ success: false as const, code, error });

export function createSellerAuthRouter(config: AuthConfig | undefined) {
  const router = Router();
  const consumed = new Map<string, number>();
  const limiter = rateLimitStub({ maxRequests: 20 });

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  registerMountedRoute(router, MOUNT, getAuthChallenge, limiter, (req, res) => {
    if (!config) return res.status(503).json(fail('AUTH_UNAVAILABLE', 'Seller sign-in is not configured'));
    const account = req.query.account;
    if (typeof account !== 'string' || !StrKey.isValidEd25519PublicKey(account) ||
        account === config.signer.publicKey()) {
      return res.status(400).json(fail('INVALID_ACCOUNT', 'account must be a Stellar public key'));
    }
    return res.json({
      transaction: issueChallenge(config, account),
      network_passphrase: config.network,
    });
  });

  registerMountedRoute(router, MOUNT, exchangeAuthToken, limiter, (req, res) => {
    if (!config) return res.status(503).json(fail('AUTH_UNAVAILABLE', 'Seller sign-in is not configured'));
    const transaction = req.body?.transaction;
    if (typeof transaction !== 'string' || transaction.length > 4096) {
      return res.status(400).json(fail('INVALID_CHALLENGE', 'transaction must be a signed challenge envelope'));
    }
    try {
      const challenge = verifyChallenge(config, transaction);
      const now = Math.floor(Date.now() / 1000);
      for (const [id, expiry] of consumed) {
        if (expiry <= now) consumed.delete(id);
      }
      if (consumed.has(challenge.id)) {
        return res.status(401).json(fail('CHALLENGE_ALREADY_USED', 'This challenge was already exchanged'));
      }
      if (consumed.size >= 10_000) return res.status(503).json(fail('AUTH_BUSY', 'Too many sign-ins in progress; try again shortly'));
      const session = issueSellerToken(config, challenge.account, now);
      consumed.set(challenge.id, challenge.expiresAt);
      return res.json({ token: session.token, expiresAt: session.expiresAt });
    } catch {
      return res.status(401).json(fail('INVALID_CHALLENGE', 'The challenge signature could not be verified'));
    }
  });

  registerMountedRoute(router, MOUNT, getAuthSession, requireSellerSession(config), (req, res) => {
    res.json({ account: req.sellerAccount });
  });

  return router;
}
