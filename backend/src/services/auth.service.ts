import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Keypair, StrKey, Transaction, TransactionBuilder, WebAuth } from '@stellar/stellar-sdk';

// Long enough for the signers of a multisig account to add their signatures.
const CHALLENGE_SECONDS = 300;
const CLOCK_SKEW_SECONDS = 5;
const TOKEN_HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

export interface AuthConfig {
  signer: Keypair;
  secret: string;
  domain: string;
  network: string;
  lifetime: number;
  /** Refresh token lifetime in seconds (AUTH_REFRESH_LIFETIME_SECONDS). */
  refreshLifetime: number;
}

/**
 * Who a token is for (`aud`). Seller and payer tokens come from the same
 * challenge but are never accepted for each other.
 */
export type TokenAudience = 'seller' | 'payer';

export interface AccessTokenClaims {
  account: string;
  /** The `jti` claim; it names the stored session the token belongs to. */
  tokenId: string;
  issuedAt: number;
  expiresAt: number;
}

// Test runs get a signer and token secret generated once per process, so no
// key is ever shared between processes or written into the repository.
let testCredentials: { signer: Keypair; secret: string } | undefined;
function processTestCredentials() {
  testCredentials ??= { signer: Keypair.random(), secret: randomBytes(32).toString('hex') };
  return testCredentials;
}

export function loadAuthConfig(env: NodeJS.ProcessEnv, network: string): AuthConfig | undefined {
  const {
    NODE_ENV, VITEST, AUTH_ALLOW_TEST_CONFIG, AUTH_SIGNING_SECRET, AUTH_TOKEN_SECRET, AUTH_HOME_DOMAIN,
    AUTH_TOKEN_LIFETIME_SECONDS = '900', AUTH_REFRESH_LIFETIME_SECONDS = '604800',
  } = env;

  if (!AUTH_SIGNING_SECRET && !AUTH_TOKEN_SECRET && !AUTH_HOME_DOMAIN) {
    // Only the test runner (or an explicit opt-in) gets throwaway credentials;
    // NODE_ENV=test alone never does.
    if (NODE_ENV !== 'production' && (VITEST === 'true' || AUTH_ALLOW_TEST_CONFIG === '1')) {
      const { signer, secret } = processTestCredentials();
      return { signer, secret, domain: 'quittance.test', network, lifetime: 900, refreshLifetime: 604800 };
    }
    if (NODE_ENV !== 'production') return undefined;
  }

  if (!AUTH_SIGNING_SECRET || !StrKey.isValidEd25519SecretSeed(AUTH_SIGNING_SECRET)) {
    throw new Error('AUTH_SIGNING_SECRET must be a Stellar signing seed');
  }
  if (!AUTH_TOKEN_SECRET || Buffer.byteLength(AUTH_TOKEN_SECRET) < 32 ||
      AUTH_TOKEN_SECRET === AUTH_SIGNING_SECRET) {
    throw new Error('AUTH_TOKEN_SECRET must be an independent secret of at least 32 bytes');
  }
  if (!AUTH_HOME_DOMAIN || AUTH_HOME_DOMAIN.length > 47 ||
      !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(AUTH_HOME_DOMAIN)) {
    throw new Error('AUTH_HOME_DOMAIN must be a hostname of at most 47 characters');
  }
  const lifetime = Number(AUTH_TOKEN_LIFETIME_SECONDS);
  if (!Number.isInteger(lifetime) || lifetime < 60 || lifetime > 3600) {
    throw new Error('AUTH_TOKEN_LIFETIME_SECONDS must be an integer from 60 to 3600');
  }
  const refreshLifetime = Number(AUTH_REFRESH_LIFETIME_SECONDS);
  if (!Number.isInteger(refreshLifetime) || refreshLifetime < lifetime || refreshLifetime > 2_592_000) {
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

export function issueChallenge(config: AuthConfig, account: string) {
  return WebAuth.buildChallengeTx(
    config.signer, account, config.domain, CHALLENGE_SECONDS, config.network, config.domain,
  );
}

/** On-ledger signers and medium threshold of a seller account (Horizon). */
export interface AccountAuthState {
  exists: boolean;
  medThreshold: number;
  signers: Array<{ key: string; weight: number; type: string }>;
}

/** An account that is not on the ledger: its master key alone, weight 1. */
export const UNFUNDED_ACCOUNT: AccountAuthState = { exists: false, medThreshold: 0, signers: [] };

/** The challenge is valid but its signatures do not reach the medium threshold. */
export class ChallengeWeightError extends Error {
  constructor(readonly requiredWeight: number, readonly providedWeight: number) {
    super('Insufficient signer weight');
  }
}

/**
 * Structure, time bounds, operations and the server signature. Returns the
 * account that must authenticate; client signatures are checked by
 * verifyChallenge once its on-ledger signers are known.
 */
export function readChallenge(config: AuthConfig, envelope: string, now = unixTime()) {
  const transaction = TransactionBuilder.fromXDR(envelope, config.network);
  // The server signature plus up to 19 client signatures (20 in all).
  if (!(transaction instanceof Transaction) || transaction.sequence !== '0' ||
      transaction.operations.length !== 2 || transaction.signatures.length < 2 ||
      transaction.signatures.length > 20) {
    throw new Error('Invalid challenge shape');
  }

  const start = Number(transaction.timeBounds?.minTime);
  const end = Number(transaction.timeBounds?.maxTime);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start <= 0 || start > now + CLOCK_SKEW_SECONDS || end <= now ||
      end - start !== CHALLENGE_SECONDS) {
    throw new Error('Invalid challenge time bounds');
  }

  const server = config.signer.publicKey();
  const [nonce, domain] = transaction.operations;
  if (nonce.type !== 'manageData' || nonce.name !== `${config.domain} auth` ||
      nonce.value?.length !== 64 || !nonce.source ||
      !StrKey.isValidEd25519PublicKey(nonce.source) || nonce.source === server ||
      domain.type !== 'manageData' || domain.name !== 'web_auth_domain' ||
      domain.source !== server || domain.value?.toString('utf8') !== config.domain) {
    throw new Error('Invalid challenge operations');
  }
  // Throws unless the server signed this challenge.
  WebAuth.readChallengeTx(envelope, server, config.network, config.domain, config.domain);
  return { account: nonce.source, id: transaction.hash().toString('hex'), expiresAt: end };
}

/**
 * Only ed25519 signers count: pre-authorized transaction and hash(x) signers
 * cannot sign a challenge. An unfunded account has only its master key.
 */
export function accountSignerWeights(account: string, state: AccountAuthState): Map<string, number> {
  const weights = new Map<string, number>();
  if (!state.exists) return weights.set(account, 1);
  for (const signer of state.signers) {
    if (signer.type !== 'ed25519_public_key' || !StrKey.isValidEd25519PublicKey(signer.key)) continue;
    if (!weights.has(signer.key)) weights.set(signer.key, Math.max(0, Number(signer.weight) || 0));
  }
  if (!weights.has(account)) weights.set(account, 0);
  return weights;
}

/**
 * A fully verified challenge: every client signature is from a current
 * signer of the account, and together they reach its medium threshold
 * (at least 1). `state` comes from Horizon at exchange time.
 */
export function verifyChallenge(
  config: AuthConfig, envelope: string, state: AccountAuthState = UNFUNDED_ACCOUNT, now = unixTime(),
) {
  const challenge = readChallenge(config, envelope, now);
  const weights = accountSignerWeights(challenge.account, state);
  // Throws when a signature is missing, repeated or from any other key.
  const signers = WebAuth.verifyChallengeTxSigners(
    envelope, config.signer.publicKey(), config.network, [...weights.keys()], config.domain, config.domain,
  );
  const provided = signers.reduce((total, key) => total + (weights.get(key) ?? 0), 0);
  const required = state.exists ? Math.max(Number(state.medThreshold) || 0, 1) : 1;
  if (provided < required) throw new ChallengeWeightError(required, provided);
  return { ...challenge, signers };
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

function issueToken(
  config: AuthConfig, audience: TokenAudience, account: string, now: number, tokenId: string,
) {
  const expiresAt = now + config.lifetime;
  const claims = { iss: issuer(config), aud: audience, sub: account, iat: now, exp: expiresAt, jti: tokenId };
  const content = `${TOKEN_HEADER}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  return { token: `${content}.${sign(config, content).toString('base64url')}`, tokenId, expiresAt };
}

export function issueSellerToken(
  config: AuthConfig, account: string, now = unixTime(), tokenId: string = randomUUID(),
) {
  return issueToken(config, 'seller', account, now, tokenId);
}

/** A short-lived payer token: read access to the receipts of `account` only. */
export function issuePayerToken(config: AuthConfig, account: string, now = unixTime()) {
  return issueToken(config, 'payer', account, now, randomUUID());
}

/** An opaque refresh token; only its hash is stored. */
export function issueRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashRefreshToken(config: AuthConfig, token: string): string {
  return createHmac('sha256', config.secret).update(`refresh:${token}`).digest('hex');
}

export class SellerTokenError extends Error {
  constructor(readonly code: 'INVALID_SESSION' | 'EXPIRED_SESSION' | 'SESSION_REVOKED') {
    super(code);
  }
}

/**
 * Checks the signature and claims only. Seller routes also need the stored
 * session to be live (see middleware/seller-session.ts).
 */
export function verifySellerTokenClaims(
  config: AuthConfig, token: string, now = unixTime(),
): AccessTokenClaims {
  return verifyTokenClaims(config, 'seller', token, now);
}

/** Payer tokens carry no stored session: signature, claims and expiry only. */
export function verifyPayerToken(config: AuthConfig, token: string, now = unixTime()): string {
  return verifyTokenClaims(config, 'payer', token, now).account;
}

function verifyTokenClaims(
  config: AuthConfig, audience: TokenAudience, token: string, now: number,
): AccessTokenClaims {
  if (token.length > 2048 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
    throw new SellerTokenError('INVALID_SESSION');
  }
  const [header, payload, signature] = token.split('.');
  const expected = sign(config, `${header}.${payload}`);
  const actual = Buffer.from(signature, 'base64url');
  if (header !== TOKEN_HEADER || actual.length !== expected.length ||
      actual.toString('base64url') !== signature || !timingSafeEqual(actual, expected)) {
    throw new SellerTokenError('INVALID_SESSION');
  }

  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  if (claims?.iss !== issuer(config) || claims.aud !== audience || typeof claims.sub !== 'string' ||
      !StrKey.isValidEd25519PublicKey(claims.sub) ||
      !Number.isSafeInteger(claims.iat) || claims.iat > now + CLOCK_SKEW_SECONDS ||
      !Number.isSafeInteger(claims.exp) || claims.exp - claims.iat !== config.lifetime ||
      typeof claims.jti !== 'string' || !claims.jti) {
    throw new SellerTokenError('INVALID_SESSION');
  }
  if (claims.exp <= now) throw new SellerTokenError('EXPIRED_SESSION');
  return { account: claims.sub, tokenId: claims.jti, issuedAt: claims.iat, expiresAt: claims.exp };
}

/** The account of a token with a valid signature and claims. */
export function verifySellerToken(config: AuthConfig, token: string, now = unixTime()): string {
  return verifySellerTokenClaims(config, token, now).account;
}
