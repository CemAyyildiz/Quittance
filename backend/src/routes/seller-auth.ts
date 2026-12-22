import { Router } from 'express';
import { StrKey } from '@stellar/stellar-sdk';
import { rateLimitStub } from '../middleware/rate-limit-stub';
import { requireSellerSession } from '../middleware/seller-session';
import { issueChallenge, issueSellerToken, verifyChallenge, type AuthConfig } from '../services/auth.service';

export function createSellerAuthRouter(config: AuthConfig | undefined) {
  const router = Router();
  const consumed = new Map<string, number>();
  const limiter = rateLimitStub({ maxRequests: 20 });

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  router.get('/challenge', limiter, (req, res) => {
    if (!config) return res.status(503).json({ code: 'AUTH_UNAVAILABLE' });
    const account = req.query.account;
    if (typeof account !== 'string' || !StrKey.isValidEd25519PublicKey(account) ||
        account === config.signer.publicKey()) {
      return res.status(400).json({ code: 'INVALID_ACCOUNT' });
    }
    return res.json({
      transaction: issueChallenge(config, account),
      network_passphrase: config.network,
    });
  });

  router.post('/token', limiter, (req, res) => {
    if (!config) return res.status(503).json({ code: 'AUTH_UNAVAILABLE' });
    const transaction = req.body?.transaction;
    if (typeof transaction !== 'string' || transaction.length > 4096) {
      return res.status(400).json({ code: 'INVALID_CHALLENGE' });
    }
    try {
      const challenge = verifyChallenge(config, transaction);
      const now = Math.floor(Date.now() / 1000);
      for (const [id, expiry] of consumed) {
        if (expiry <= now) consumed.delete(id);
      }
      if (consumed.has(challenge.id)) {
        return res.status(401).json({ code: 'CHALLENGE_ALREADY_USED' });
      }
      if (consumed.size >= 10_000) return res.status(503).json({ code: 'AUTH_BUSY' });
      const session = issueSellerToken(config, challenge.account, now);
      consumed.set(challenge.id, challenge.expiresAt);
      return res.json({ token: session.token, expiresAt: session.expiresAt });
    } catch {
      return res.status(401).json({ code: 'INVALID_CHALLENGE' });
    }
  });

  router.get('/session', requireSellerSession(config), (req, res) => {
    res.json({ account: req.sellerAccount });
  });

  return router;
}
