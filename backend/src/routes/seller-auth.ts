import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { StrKey } from '@stellar/stellar-sdk';
import { asyncHandler } from '../middleware/async-handler';
import { rateLimitStub } from '../middleware/rate-limit-stub';
import { requireSellerSession } from '../middleware/seller-session';
import {
  hashRefreshToken,
  issueChallenge,
  issueRefreshToken,
  issueSellerToken,
  readChallengeId,
  verifyChallenge,
  type AuthConfig,
} from '../services/auth.service';
import { getSessionStore } from '../storage/session-store';

function unixTime() {
  return Math.floor(Date.now() / 1000);
}

export function createSellerAuthRouter(config: AuthConfig | undefined) {
  const router = Router();
  const limiter = rateLimitStub({ maxRequests: 20 });

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  router.get('/challenge', limiter, asyncHandler(async (req, res) => {
    if (!config) {
      res.status(503).json({ code: 'AUTH_UNAVAILABLE' });
      return;
    }
    const account = req.query.account;
    if (
      typeof account !== 'string' ||
      !StrKey.isValidEd25519PublicKey(account) ||
      account === config.signer.publicKey()
    ) {
      res.status(400).json({ code: 'INVALID_ACCOUNT' });
      return;
    }

    const transaction = issueChallenge(config, account);
    const challenge = readChallengeId(config, transaction);
    const store = await getSessionStore();
    const remembered = await store.rememberNonce(challenge.id, challenge.expiresAt * 1000);
    if (!remembered) {
      res.status(503).json({ code: 'AUTH_BUSY' });
      return;
    }
    res.json({
      transaction,
      network_passphrase: config.network,
    });
  }));

  router.post('/token', limiter, asyncHandler(async (req, res) => {
    if (!config) {
      res.status(503).json({ code: 'AUTH_UNAVAILABLE' });
      return;
    }
    const transaction = req.body?.transaction;
    if (typeof transaction !== 'string' || transaction.length > 4096) {
      res.status(400).json({ code: 'INVALID_CHALLENGE' });
      return;
    }

    try {
      const challenge = verifyChallenge(config, transaction);
      const store = await getSessionStore();
      const consumed = await store.consumeNonce(challenge.id, Date.now());
      if (consumed === 'replayed') {
        res.status(401).json({ code: 'CHALLENGE_REPLAYED' });
        return;
      }
      if (consumed !== 'ok') {
        res.status(401).json({ code: 'INVALID_CHALLENGE' });
        return;
      }

      const now = unixTime();
      const access = issueSellerToken(config, challenge.account, now);
      const refreshToken = issueRefreshToken();
      await store.createSession({
        tokenId: access.tokenId,
        familyId: randomUUID(),
        account: challenge.account,
        issuedAt: now,
        expiresAt: access.expiresAt,
        refreshExpiresAt: now + config.refreshLifetime,
        refreshTokenHash: hashRefreshToken(refreshToken),
      });
      res.json({
        token: access.token,
        refreshToken,
        expiresAt: access.expiresAt,
      });
    } catch {
      res.status(401).json({ code: 'INVALID_CHALLENGE' });
    }
  }));

  router.post('/refresh', limiter, asyncHandler(async (req, res) => {
    if (!config) {
      res.status(503).json({ code: 'AUTH_UNAVAILABLE' });
      return;
    }
    const refreshToken = req.body?.refreshToken;
    if (typeof refreshToken !== 'string' || refreshToken.length < 16 || refreshToken.length > 256) {
      res.status(401).json({ code: 'INVALID_REFRESH' });
      return;
    }

    const store = await getSessionStore();
    const now = unixTime();
    const nextTokenId = randomUUID();
    const nextRefresh = issueRefreshToken();
    const rotated = await store.rotateRefresh({
      refreshTokenHash: hashRefreshToken(refreshToken),
      nextRefreshTokenHash: hashRefreshToken(nextRefresh),
      nextTokenId,
      issuedAt: now,
      expiresAt: now + config.lifetime,
      nowMs: Date.now(),
    });

    if (rotated.status === 'rotated') {
      const access = issueSellerToken(config, rotated.session.account, now, rotated.session.tokenId);
      res.json({
        token: access.token,
        refreshToken: nextRefresh,
        expiresAt: access.expiresAt,
      });
      return;
    }
    if (rotated.status === 'reused') {
      res.status(401).json({ code: 'REFRESH_REUSED' });
      return;
    }
    res.status(401).json({ code: 'INVALID_REFRESH' });
  }));

  router.post('/logout', requireSellerSession(config), asyncHandler(async (req, res) => {
    const store = await getSessionStore();
    if (req.sellerTokenId) await store.revokeSession(req.sellerTokenId);
    res.json({ ok: true });
  }));

  router.post('/logout-all', requireSellerSession(config), asyncHandler(async (req, res) => {
    const store = await getSessionStore();
    if (req.sellerAccount) await store.revokeAccount(req.sellerAccount);
    res.json({ ok: true });
  }));

  router.get('/session', requireSellerSession(config), (req, res) => {
    res.json({ account: req.sellerAccount });
  });

  router.get('/sessions', requireSellerSession(config), asyncHandler(async (req, res) => {
    const store = await getSessionStore();
    const sessions = req.sellerAccount
      ? await store.listActiveSessions(req.sellerAccount, unixTime())
      : [];
    res.json({
      sessions: sessions.map((session) => ({
        id: session.familyId,
        issuedAt: session.issuedAt,
        expiresAt: session.refreshExpiresAt,
        lastSeen: session.lastSeen,
        current: session.tokenId === req.sellerTokenId,
      })),
    });
  }));

  return router;
}
