/**
 * Seller wallet authentication: SEP-10 style challenges and HMAC session tokens.
 *
 * This is the minimum challenge and session issuance needed by the session
 * lifecycle work. Access tokens stay compact HMAC-signed payloads; revocation
 * and refresh rotation live in the session store.
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Keypair, StrKey, Transaction, TransactionBuilder, WebAuth } from '@stellar/stellar-sdk';

const CHALLENGE_SECONDS = 120;
const CLOCK_SKEW_SECONDS = 5;
const TOKEN_HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

export interface AuthConfig {
  signer: Keypair;
  secret: string;
  domain: string;
  network: string;
  lifetime: number;
  refreshLifetime: number;
}

export interface AccessTokenClaims {
  account: string;
  tokenId: string;
  issuedAt: number;
  expiresAt: number;
}

export function loadAuthConfig(env: NodeJS.ProcessEnv, network: string): AuthConfig | undefined {
  const {
    NODE_ENV,
    AUTH_SIGNING_SECRET,
    AUTH_TOKEN_SECRET,
    AUTH_HOME_DOMAIN,
    AUTH_TOKEN_LIFETIME_SECONDS = '900',
    AUTH_REFRESH_LIFETIME_SECONDS = '604800',
  } = env;

  if (!AUTH_SIGNING_SECRET && !AUTH_TOKEN_SECRET && !AUTH_HOME_DOMAIN) {
    if (NODE_ENV === 'test') {
      return {
        signer: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)),
        secret: 'local-test-only-session-secret-not-for-deployment',
        domain: 'quittance.test',
        network,
        lifetime: 900,
        refreshLifetime: 604800,
      };
    }
    if (NODE_ENV !== 'production') return undefined;
  }

  if (!AUTH_SIGNING_SECRET || !StrKey.isValidEd25519SecretSeed(AUTH_SIGNING_SECRET)) {
    throw new Error('AUTH_SIGNING_SECRET must be a Stellar signing seed');
  }
  if (
    !AUTH_TOKEN_SECRET ||
    Buffer.byteLength(AUTH_TOKEN_SECRET) < 32 ||
    AUTH_TOKEN_SECRET === AUTH_SIGNING_SECRET
  ) {
    throw new Error('AUTH_TOKEN_SECRET must be an independent secret of at least 32 bytes');
  }
  if (
    !AUTH_HOME_DOMAIN ||
    AUTH_HOME_DOMAIN.length > 47 ||
    !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(AUTH_HOME_DOMAIN)
  ) {
    throw new Error('AUTH_HOME_DOMAIN must be a hostname of at most 47 characters');
  }

  const lifetime = Number(AUTH_TOKEN_LIFETIME_SECONDS);
  if (!Number.isInteger(lifetime) || lifetime < 60 || lifetime > 3600) {
    throw new Error('AUTH_TOKEN_LIFETIME_SECONDS must be an integer from 60 to 3600');
  }
  const refreshLifetime = Number(AUTH_REFRESH_LIFETIME_SECONDS);
  if (!Number.isInteger(refreshLifetime) || refreshLifetime < lifetime || refreshLifetime > 2592000) {
    throw new Error('AUTH_REFRESH_LIFETIME_SECONDS must be an integer from the access lifetime to 2592000');
  }

  return {
    signer: Keypair.fromSecret(AUTH_SIGNING_SECRET),
    secret: AUTH_TOKEN_SECRET,
    domain: AUTH_HOME_DOMAIN.toLowerCase(),
    network,
    lifetime,
    refreshLifetime,
  };
}

export function issueChallenge(config: AuthConfig, account: string): string {
  return WebAuth.buildChallengeTx(
    config.signer,
    account,
    config.domain,
    CHALLENGE_SECONDS,
    config.network,
    config.domain,
  );
}

export function readChallengeId(config: AuthConfig, envelope: string): { id: string; expiresAt: number } {
  const transaction = TransactionBuilder.fromXDR(envelope, config.network);
  if (!(transaction instanceof Transaction)) {
    throw new Error('Invalid challenge shape');
  }
  const expiresAt = Number(transaction.timeBounds?.maxTime);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    throw new Error('Invalid challenge time bounds');
  }
  return { id: transaction.hash().toString('hex'), expiresAt };
}

export function verifyChallenge(config: AuthConfig, envelope: string, now = unixTime()) {
  const transaction = TransactionBuilder.fromXDR(envelope, config.network);
  if (
    !(transaction instanceof Transaction) ||
    transaction.sequence !== '0' ||
    transaction.operations.length !== 2 ||
    transaction.signatures.length !== 2
  ) {
    throw new Error('Invalid challenge shape');
  }

  const start = Number(transaction.timeBounds?.minTime);
  const end = Number(transaction.timeBounds?.maxTime);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start <= 0 ||
    start > now + CLOCK_SKEW_SECONDS ||
    end <= now ||
    end - start !== CHALLENGE_SECONDS
  ) {
    throw new Error('Invalid challenge time bounds');
  }

  const server = config.signer.publicKey();
  const [nonce, domain] = transaction.operations;
  if (
    nonce.type !== 'manageData' ||
    nonce.name !== `${config.domain} auth` ||
    nonce.value?.length !== 64 ||
    !nonce.source ||
    !StrKey.isValidEd25519PublicKey(nonce.source) ||
    nonce.source === server ||
    domain.type !== 'manageData' ||
    domain.name !== 'web_auth_domain' ||
    domain.source !== server ||
    domain.value?.toString('utf8') !== config.domain
  ) {
    throw new Error('Invalid challenge operations');
  }

  const signers = WebAuth.verifyChallengeTxSigners(
    envelope,
    server,
    config.network,
    [nonce.source],
    config.domain,
    config.domain,
  );
  if (!signers.includes(nonce.source)) throw new Error('Invalid client signature');
  return { account: nonce.source, id: transaction.hash().toString('hex'), expiresAt: end };
}

function unixTime() {
  return Math.floor(Date.now() / 1000);
}

function issuer(config: AuthConfig) {
  return JSON.stringify([config.domain, config.network, config.signer.publicKey()]);
}

function sign(config: AuthConfig, data: string) {
  return createHmac('sha256', config.secret).update(data).digest();
}

export function issueSellerToken(
  config: AuthConfig,
  account: string,
  now = unixTime(),
  tokenId: string = randomUUID(),
) {
  const expiresAt = now + config.lifetime;
  const claims = { iss: issuer(config), sub: account, iat: now, exp: expiresAt, jti: tokenId };
  const content = `${TOKEN_HEADER}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  return {
    token: `${content}.${sign(config, content).toString('base64url')}`,
    tokenId,
    expiresAt,
  };
}

export function issueRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashRefreshToken(token: string): string {
  return createHmac('sha256', 'quittance-refresh').update(token).digest('hex');
}

export class SellerTokenError extends Error {
  constructor(readonly code: 'INVALID_SESSION' | 'EXPIRED_SESSION') {
    super(code);
  }
}

export function verifySellerToken(config: AuthConfig, token: string, now = unixTime()): AccessTokenClaims {
  if (token.length > 2048 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
    throw new SellerTokenError('INVALID_SESSION');
  }
  const [header, payload, signature] = token.split('.');
  const expected = sign(config, `${header}.${payload}`);
  const actual = Buffer.from(signature, 'base64url');
  if (
    header !== TOKEN_HEADER ||
    actual.length !== expected.length ||
    actual.toString('base64url') !== signature ||
    !timingSafeEqual(actual, expected)
  ) {
    throw new SellerTokenError('INVALID_SESSION');
  }

  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  if (
    claims?.iss !== issuer(config) ||
    typeof claims.sub !== 'string' ||
    !StrKey.isValidEd25519PublicKey(claims.sub) ||
    !Number.isSafeInteger(claims.iat) ||
    claims.iat > now + CLOCK_SKEW_SECONDS ||
    !Number.isSafeInteger(claims.exp) ||
    claims.exp - claims.iat !== config.lifetime ||
    typeof claims.jti !== 'string' ||
    !claims.jti
  ) {
    throw new SellerTokenError('INVALID_SESSION');
  }
  if (claims.exp <= now) throw new SellerTokenError('EXPIRED_SESSION');
  return {
    account: claims.sub as string,
    tokenId: claims.jti as string,
    issuedAt: claims.iat as number,
    expiresAt: claims.exp as number,
  };
}
