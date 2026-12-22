/**
 * Minimum wallet-signed session used by the payer receipts routes.
 *
 * Issues #1283 and #1205 (full seller challenge flow and frontend sign-in)
 * are still open and not on main. This module is only the session surface
 * receipts need: a SEP-10 style challenge, an HMAC token, and verification.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  Keypair,
  StrKey,
  Transaction,
  TransactionBuilder,
  WebAuth,
} from '@stellar/stellar-sdk';

const CHALLENGE_SECONDS = 120;
const CLOCK_SKEW_SECONDS = 5;
const TOKEN_HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString(
  'base64url',
);

export interface AuthConfig {
  signer: Keypair;
  secret: string;
  domain: string;
  network: string;
  lifetime: number;
}

export class WalletSessionError extends Error {
  constructor(readonly code: 'INVALID_SESSION' | 'EXPIRED_SESSION' | 'SESSION_REQUIRED') {
    super(code);
  }
}

let cachedConfig: AuthConfig | undefined;
let cachedNetwork: string | undefined;

export function loadAuthConfig(
  env: NodeJS.ProcessEnv,
  network: string,
): AuthConfig | undefined {
  if (cachedConfig && cachedNetwork === network) {
    return cachedConfig;
  }

  const {
    NODE_ENV,
    AUTH_SIGNING_SECRET,
    AUTH_TOKEN_SECRET,
    AUTH_HOME_DOMAIN,
    AUTH_TOKEN_LIFETIME_SECONDS = '900',
  } = env;

  const lifetime = Number(AUTH_TOKEN_LIFETIME_SECONDS);
  const safeLifetime =
    Number.isInteger(lifetime) && lifetime >= 60 && lifetime <= 3600 ? lifetime : 900;

  if (NODE_ENV === 'test') {
    cachedConfig = {
      signer: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)),
      secret: 'local-test-only-session-secret-not-for-deployment',
      domain: 'quittance.test',
      network,
      lifetime: 900,
    };
    cachedNetwork = network;
    return cachedConfig;
  }

  if (AUTH_SIGNING_SECRET && AUTH_TOKEN_SECRET && AUTH_HOME_DOMAIN) {
    if (!StrKey.isValidEd25519SecretSeed(AUTH_SIGNING_SECRET)) {
      throw new Error('AUTH_SIGNING_SECRET must be a Stellar signing seed');
    }
    if (Buffer.byteLength(AUTH_TOKEN_SECRET) < 32 || AUTH_TOKEN_SECRET === AUTH_SIGNING_SECRET) {
      throw new Error('AUTH_TOKEN_SECRET must be an independent secret of at least 32 bytes');
    }
    cachedConfig = {
      signer: Keypair.fromSecret(AUTH_SIGNING_SECRET),
      secret: AUTH_TOKEN_SECRET,
      domain: AUTH_HOME_DOMAIN.toLowerCase(),
      network,
      lifetime: safeLifetime,
    };
    cachedNetwork = network;
    return cachedConfig;
  }

  // Keep existing invoice routes bootable when seller auth (#1283) is not
  // configured yet. Receipts still require a signed wallet session.
  if (NODE_ENV !== 'production') {
    cachedConfig = {
      signer: Keypair.random(),
      secret: randomBytes(32).toString('hex'),
      domain: 'localhost',
      network,
      lifetime: safeLifetime,
    };
    cachedNetwork = network;
    return cachedConfig;
  }

  return undefined;
}

/** Test helper: drop the cached config so a later load can pick up env changes. */
export function resetAuthConfig(): void {
  cachedConfig = undefined;
  cachedNetwork = undefined;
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

export function verifyChallenge(
  config: AuthConfig,
  envelope: string,
  now = unixTime(),
): { account: string; id: string; expiresAt: number } {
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
  if (!signers.includes(nonce.source)) {
    throw new Error('Invalid client signature');
  }
  return {
    account: nonce.source,
    id: transaction.hash().toString('hex'),
    expiresAt: end,
  };
}

function unixTime(): number {
  return Math.floor(Date.now() / 1000);
}

function issuer(config: AuthConfig): string {
  return JSON.stringify([config.domain, config.network, config.signer.publicKey()]);
}

function sign(config: AuthConfig, data: string): Buffer {
  return createHmac('sha256', config.secret).update(data).digest();
}

export function issueWalletToken(
  config: AuthConfig,
  account: string,
  now = unixTime(),
): { token: string; expiresAt: number } {
  const expiresAt = now + config.lifetime;
  const claims = {
    iss: issuer(config),
    sub: account,
    iat: now,
    exp: expiresAt,
    jti: randomUUID(),
  };
  const content = `${TOKEN_HEADER}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  return {
    token: `${content}.${sign(config, content).toString('base64url')}`,
    expiresAt,
  };
}

export function verifyWalletToken(
  config: AuthConfig,
  token: string,
  now = unixTime(),
): string {
  if (token.length > 2048 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
    throw new WalletSessionError('INVALID_SESSION');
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
    throw new WalletSessionError('INVALID_SESSION');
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
    throw new WalletSessionError('INVALID_SESSION');
  }
  if (claims.exp <= now) {
    throw new WalletSessionError('EXPIRED_SESSION');
  }
  return claims.sub as string;
}
