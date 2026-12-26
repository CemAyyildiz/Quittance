import { randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { StrKey, Transaction } from '@stellar/stellar-sdk';
import { rateLimitStub } from '../middleware/rate-limit-stub';
import { registerMountedRoute } from './define-route';
import {
  exchangeAuthToken, exchangePayerToken, getAuthChallenge, getAuthSession, listAuthSessions,
  logoutAllAuthSessions, logoutAuthSession, refreshAuthSession,
} from './definitions/auth';
import { requireSellerSession } from '../middleware/seller-session';
import {
  ChallengeWeightError, hashRefreshToken, issueChallenge, issuePayerToken, issueRefreshToken, issueSellerToken,
  readChallenge, verifyChallenge, type AccountAuthState, type AuthConfig,
} from '../services/auth.service';
import stellarService from '../services/stellar.service';
import { getSessionStore, SessionStoreFullError } from '../storage/session-store';

const MOUNT = '/api/auth';

const fail = (code: string, error: string) => ({ success: false as const, code, error });

const unixTime = () => Math.floor(Date.now() / 1000);

type AsyncHandler = (req: Request, res: Response) => Promise<unknown>;
const handle = (fn: AsyncHandler) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res).catch(next);
};

/**
 * The address a challenge budget is counted against: the IPv4 address, or
 * the /64 prefix of an IPv6 address (one client usually holds a whole /64).
 */
export function challengeClientKey(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const address = ip.split('%')[0].toLowerCase();
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (v4) return v4[1];
  if (!address.includes(':')) return address;
  const [head, tail] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined
    ? left
    : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((group) => (parseInt(group, 16) || 0).toString(16)).join(':')}::/64`;
}

export function createSellerAuthRouter(config: AuthConfig | undefined) {
  const router = Router();
  const limiter = rateLimitStub({ maxRequests: 20 });
  const unavailable = (res: Response) =>
    res.status(503).json(fail('AUTH_UNAVAILABLE', 'Seller sign-in is not configured'));

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  registerMountedRoute(router, MOUNT, getAuthChallenge, limiter, handle(async (req, res) => {
    if (!config) return unavailable(res);
    const account = req.query.account;
    if (typeof account !== 'string' || !StrKey.isValidEd25519PublicKey(account) ||
        account === config.signer.publicKey()) {
      return res.status(400).json(fail('INVALID_ACCOUNT', 'account must be a Stellar public key'));
    }
    const transaction = issueChallenge(config, account);
    const challenge = new Transaction(transaction, config.network);
    const expiresAt = Number(challenge.timeBounds?.maxTime);
    // The nonce is remembered here and consumed once by POST /token.
    const store = await getSessionStore();
    const remembered = await store.rememberNonce(
      challenge.hash().toString('hex'), expiresAt * 1000, challengeClientKey(req.ip),
    );
    if (remembered === 'client_limit') {
      res.set('Retry-After', '60');
      return res.status(429).json(fail('TOO_MANY_CHALLENGES', 'Too many sign-in challenges are open; try again shortly'));
    }
    if (remembered !== 'ok') {
      return res.status(503).json(fail('AUTH_BUSY', 'Too many sign-ins in progress; try again shortly'));
    }
    return res.json({ transaction, network_passphrase: config.network });
  }));

  /**
   * Verify the signed challenge in the body and consume its nonce. Returns
   * the account, or null once an error response has been sent.
   */
  async function exchangeChallenge(config: AuthConfig, req: Request, res: Response): Promise<string | null> {
    const transaction = req.body?.transaction;
    if (typeof transaction !== 'string' || transaction.length > 4096) {
      res.status(400).json(fail('INVALID_CHALLENGE', 'transaction must be a signed challenge envelope'));
      return null;
    }
    let account: string;
    try {
      account = readChallenge(config, transaction).account;
    } catch {
      res.status(401).json(fail('INVALID_CHALLENGE', 'The challenge signature could not be verified'));
      return null;
    }
    // Signers and thresholds as they are on the ledger now. An outage is a
    // 503, never a fallback to the master key.
    let state: AccountAuthState;
    try {
      state = await stellarService.loadAccountAuthState(account);
    } catch {
      res.status(503).json(fail('HORIZON_UNAVAILABLE', 'Horizon is unavailable; try again shortly'));
      return null;
    }
    let challenge: ReturnType<typeof verifyChallenge>;
    try {
      challenge = verifyChallenge(config, transaction, state);
    } catch (error) {
      if (error instanceof ChallengeWeightError) {
        // The challenge stays open, so more signers can add their signatures.
        res.status(401).json({
          ...fail('INSUFFICIENT_SIGNER_WEIGHT', 'The signatures do not reach the account medium threshold'),
          requiredWeight: error.requiredWeight,
          providedWeight: error.providedWeight,
        });
        return null;
      }
      res.status(401).json(fail('INVALID_CHALLENGE', 'The challenge signature could not be verified'));
      return null;
    }
    const store = await getSessionStore();
    const consumed = await store.consumeNonce(challenge.id, Date.now());
    if (consumed === 'replayed') {
      res.status(401).json(fail('CHALLENGE_ALREADY_USED', 'This challenge was already exchanged'));
      return null;
    }
    if (consumed !== 'ok') {
      res.status(401).json(fail('INVALID_CHALLENGE', 'The challenge signature could not be verified'));
      return null;
    }
    return challenge.account;
  }

  registerMountedRoute(router, MOUNT, exchangeAuthToken, limiter, handle(async (req, res) => {
    if (!config) return unavailable(res);
    const account = await exchangeChallenge(config, req, res);
    if (!account) return undefined;
    const store = await getSessionStore();
    const now = unixTime();
    const access = issueSellerToken(config, account, now);
    const refreshToken = issueRefreshToken();
    try {
      await store.createSession({
        tokenId: access.tokenId,
        familyId: randomUUID(),
        account,
        issuedAt: now,
        expiresAt: access.expiresAt,
        refreshExpiresAt: now + config.refreshLifetime,
        refreshTokenHash: hashRefreshToken(config, refreshToken),
      });
    } catch (error) {
      if (!(error instanceof SessionStoreFullError)) throw error;
      return res.status(503).json(fail('AUTH_BUSY', 'Too many sign-ins in progress; try again shortly'));
    }
    return res.json({ token: access.token, refreshToken, expiresAt: access.expiresAt });
  }));

  // A payer token reads the receipts of its account only. It is not stored
  // and cannot be refreshed: the payer signs a new challenge after expiry.
  registerMountedRoute(router, MOUNT, exchangePayerToken, limiter, handle(async (req, res) => {
    if (!config) return unavailable(res);
    const account = await exchangeChallenge(config, req, res);
    if (!account) return undefined;
    const { token, expiresAt } = issuePayerToken(config, account);
    return res.json({ token, expiresAt });
  }));

  registerMountedRoute(router, MOUNT, refreshAuthSession, limiter, handle(async (req, res) => {
    if (!config) return unavailable(res);
    const refreshToken = req.body?.refreshToken;
    if (typeof refreshToken !== 'string' || refreshToken.length < 16 || refreshToken.length > 256) {
      return res.status(401).json(fail('INVALID_REFRESH', 'The refresh token is invalid or expired'));
    }
    const store = await getSessionStore();
    const now = unixTime();
    const nextRefresh = issueRefreshToken();
    const rotated = await store.rotateRefresh({
      refreshTokenHash: hashRefreshToken(config, refreshToken),
      nextRefreshTokenHash: hashRefreshToken(config, nextRefresh),
      nextTokenId: randomUUID(),
      issuedAt: now,
      expiresAt: now + config.lifetime,
      nowMs: Date.now(),
    });
    if (rotated.status === 'rotated') {
      const access = issueSellerToken(config, rotated.session.account, now, rotated.session.tokenId);
      return res.json({ token: access.token, refreshToken: nextRefresh, expiresAt: access.expiresAt });
    }
    if (rotated.status === 'reused') {
      return res.status(401).json(fail('REFRESH_REUSED', 'The refresh token was already used; sign in again'));
    }
    return res.status(401).json(fail('INVALID_REFRESH', 'The refresh token is invalid or expired'));
  }));

  registerMountedRoute(router, MOUNT, logoutAuthSession, requireSellerSession(config), handle(async (req, res) => {
    const store = await getSessionStore();
    if (req.sellerTokenId) await store.revokeSession(req.sellerTokenId);
    return res.json({ ok: true });
  }));

  registerMountedRoute(router, MOUNT, logoutAllAuthSessions, requireSellerSession(config), handle(async (req, res) => {
    const store = await getSessionStore();
    const revoked = req.sellerAccount ? await store.revokeAccount(req.sellerAccount) : 0;
    return res.json({ ok: true, revoked });
  }));

  registerMountedRoute(router, MOUNT, getAuthSession, requireSellerSession(config), (req, res) => {
    res.json({ account: req.sellerAccount });
  });

  registerMountedRoute(router, MOUNT, listAuthSessions, requireSellerSession(config), handle(async (req, res) => {
    const store = await getSessionStore();
    const sessions = req.sellerAccount ? await store.listActiveSessions(req.sellerAccount, unixTime()) : [];
    return res.json({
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
