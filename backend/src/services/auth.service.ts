import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  Keypair,
  StrKey,
  Transaction,
  WebAuth,
} from '@stellar/stellar-sdk';
import { NETWORK_PASSPHRASE } from '../config/stellar';
import stellarService, {
  HorizonUnavailableError,
  type AccountAuthState,
} from './stellar.service';
import { isValidPublicKey } from '../utils/public-key-guard';

const CHALLENGE_TIMEOUT_SECONDS = 300;
const CLOCK_SKEW_SECONDS = 5;
const TOKEN_HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString(
  'base64url',
);
const TEST_SIGNING_SEED = Buffer.alloc(32, 7);
const TEST_TOKEN_SECRET = 'local-test-only-session-secret-not-for-deployment';
const TEST_HOME_DOMAIN = 'quittance.test';

export interface AuthConfig {
  signer: Keypair;
  secret: string;
  domain: string;
  network: string;
  lifetime: number;
}

export interface SellerSession {
  account: string;
  signers: string[];
}

export interface IssuedSellerToken {
  token: string;
  expiresAt: number;
}

export class AuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

export class SellerTokenError extends Error {
  constructor(readonly code: 'INVALID_SESSION' | 'EXPIRED_SESSION') {
    super(code);
    this.name = 'SellerTokenError';
  }
}

export type AccountAuthLoader = (account: string) => Promise<AccountAuthState>;

let accountAuthLoader: AccountAuthLoader = (account) =>
  stellarService.loadAccountAuthState(account);

/** Replace the Horizon-backed signer lookup. Pass `null` to restore the default. */
export function setAccountAuthLoader(loader: AccountAuthLoader | null): void {
  accountAuthLoader = loader ?? ((account) => stellarService.loadAccountAuthState(account));
}

const consumedChallenges = new Map<string, number>();

export function clearConsumedChallenges(): void {
  consumedChallenges.clear();
}

function unixTime(): number {
  return Math.floor(Date.now() / 1000);
}

function isClassicAccount(account: unknown): account is string {
  return typeof account === 'string' && StrKey.isValidEd25519PublicKey(account) && isValidPublicKey(account);
}

/**
 * Read auth configuration from the environment.
 *
 * Under `NODE_ENV=test` a deterministic key is used so the suite can issue
 * challenges without deployment secrets. Outside tests, missing configuration
 * disables the auth routes instead of taking down the invoice API.
 */
export function loadAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
  network: string = NETWORK_PASSPHRASE,
): AuthConfig | undefined {
  const {
    NODE_ENV,
    AUTH_SIGNING_SECRET,
    AUTH_TOKEN_SECRET,
    AUTH_HOME_DOMAIN,
    AUTH_TOKEN_LIFETIME_SECONDS = '900',
  } = env;

  if (!AUTH_SIGNING_SECRET && !AUTH_TOKEN_SECRET && !AUTH_HOME_DOMAIN) {
    if (NODE_ENV === 'test') {
      return {
        signer: Keypair.fromRawEd25519Seed(TEST_SIGNING_SEED),
        secret: TEST_TOKEN_SECRET,
        domain: TEST_HOME_DOMAIN,
        network,
        lifetime: 900,
      };
    }
    return undefined;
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

  return {
    signer: Keypair.fromSecret(AUTH_SIGNING_SECRET),
    secret: AUTH_TOKEN_SECRET,
    domain: AUTH_HOME_DOMAIN.toLowerCase(),
    network,
    lifetime,
  };
}

let cachedConfig: AuthConfig | undefined | null = null;

export function getAuthConfig(): AuthConfig | undefined {
  if (cachedConfig === null) {
    cachedConfig = loadAuthConfig();
  }
  return cachedConfig ?? undefined;
}

/** Reset cached configuration. Used by tests that stub process.env. */
export function resetAuthConfigCache(): void {
  cachedConfig = null;
}

export function issueChallenge(config: AuthConfig, account: string): string {
  if (!isClassicAccount(account) || account === config.signer.publicKey()) {
    throw new AuthError(400, 'INVALID_ACCOUNT', 'account must be a classic Stellar public key');
  }
  return WebAuth.buildChallengeTx(
    config.signer,
    account,
    config.domain,
    CHALLENGE_TIMEOUT_SECONDS,
    config.network,
    config.domain,
  );
}

interface VerifiedChallenge {
  account: string;
  id: string;
  expiresAt: number;
  tx: Transaction;
}

function readSignedChallenge(config: AuthConfig, envelope: string): VerifiedChallenge {
  let parsed: ReturnType<typeof WebAuth.readChallengeTx>;
  try {
    parsed = WebAuth.readChallengeTx(
      envelope,
      config.signer.publicKey(),
      config.network,
      config.domain,
      config.domain,
    );
  } catch {
    throw new AuthError(401, 'INVALID_CHALLENGE', 'Challenge transaction is invalid');
  }

  const { tx, clientAccountID } = parsed;
  if (!isClassicAccount(clientAccountID)) {
    throw new AuthError(401, 'INVALID_CHALLENGE', 'Challenge account is invalid');
  }

  const now = unixTime();
  const start = Number(tx.timeBounds?.minTime);
  const end = Number(tx.timeBounds?.maxTime);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start <= 0 ||
    start > now + CLOCK_SKEW_SECONDS ||
    end <= now
  ) {
    throw new AuthError(401, 'INVALID_CHALLENGE', 'Challenge validity window is invalid');
  }

  return {
    account: clientAccountID,
    id: tx.hash().toString('hex'),
    expiresAt: end,
    tx,
  };
}

interface WeightedSigner {
  key: string;
  weight: number;
}

/**
 * Keep only ed25519 (`G...`) signers. Pre-authorized transaction and hash(x)
 * signers cannot produce a wallet signature and must not contribute weight.
 */
export function ed25519SignersFromAccount(
  account: string,
  state: AccountAuthState,
): WeightedSigner[] {
  if (!state.exists) {
    return [{ key: account, weight: 1 }];
  }

  const weighted: WeightedSigner[] = [];
  const seen = new Set<string>();

  for (const signer of state.signers) {
    if (signer.type !== 'ed25519_public_key') continue;
    if (!StrKey.isValidEd25519PublicKey(signer.key)) continue;
    if (seen.has(signer.key)) continue;
    seen.add(signer.key);
    weighted.push({ key: signer.key, weight: Number(signer.weight) || 0 });
  }

  if (!seen.has(account)) {
    weighted.push({ key: account, weight: 0 });
  }

  return weighted;
}

function uniqueVerifiedClientSigners(
  tx: Transaction,
  serverAccount: string,
  allowed: WeightedSigner[],
): string[] {
  const allowedKeys = allowed.map((signer) => signer.key);
  const found = WebAuth.gatherTxSigners(tx, [serverAccount, ...allowedKeys]);
  const unique = new Set<string>();
  for (const key of found) {
    if (key !== serverAccount) unique.add(key);
  }
  return [...unique];
}

function weightOf(signers: WeightedSigner[], keys: string[]): number {
  const weights = new Map(signers.map((signer) => [signer.key, signer.weight]));
  let total = 0;
  for (const key of keys) {
    total += weights.get(key) ?? 0;
  }
  return total;
}

function requiredWeight(state: AccountAuthState): number {
  if (!state.exists) return 1;
  // A medium threshold of 0 still requires at least one valid signature.
  return Math.max(Number(state.medThreshold) || 0, 1);
}

function pruneConsumed(now: number): void {
  for (const [id, expiry] of consumedChallenges) {
    if (expiry <= now) consumedChallenges.delete(id);
  }
}

export async function verifyChallengeAndCollectSigners(
  config: AuthConfig,
  envelope: string,
): Promise<{ account: string; signers: string[]; id: string; expiresAt: number }> {
  const challenge = readSignedChallenge(config, envelope);

  let state: AccountAuthState;
  try {
    state = await accountAuthLoader(challenge.account);
  } catch (error) {
    if (error instanceof HorizonUnavailableError || (error as Error)?.name === 'HorizonUnavailableError') {
      throw new AuthError(503, 'HORIZON_UNAVAILABLE', 'Horizon is unavailable');
    }
    throw new AuthError(503, 'HORIZON_UNAVAILABLE', 'Horizon is unavailable');
  }

  const weighted = ed25519SignersFromAccount(challenge.account, state);
  const signers = uniqueVerifiedClientSigners(
    challenge.tx,
    config.signer.publicKey(),
    weighted,
  );

  if (signers.length === 0) {
    throw new AuthError(401, 'INVALID_CHALLENGE', 'Challenge is missing a valid client signature');
  }

  const providedWeight = weightOf(weighted, signers);
  const needed = requiredWeight(state);
  if (providedWeight < needed) {
    throw new AuthError(
      401,
      'INSUFFICIENT_SIGNER_WEIGHT',
      'Collected signatures do not meet the account medium threshold',
      {
        requiredWeight: needed,
        providedWeight,
        canCollectMoreSignatures: true,
      },
    );
  }

  return {
    account: challenge.account,
    signers,
    id: challenge.id,
    expiresAt: challenge.expiresAt,
  };
}

function issuer(config: AuthConfig): string {
  return JSON.stringify([config.domain, config.network, config.signer.publicKey()]);
}

function signToken(config: AuthConfig, data: string): Buffer {
  return createHmac('sha256', config.secret).update(data).digest();
}

export function issueSellerToken(
  config: AuthConfig,
  account: string,
  signers: string[],
  now = unixTime(),
): IssuedSellerToken {
  const expiresAt = now + config.lifetime;
  const claims = {
    iss: issuer(config),
    sub: account,
    signers,
    iat: now,
    exp: expiresAt,
    jti: randomUUID(),
  };
  const content = `${TOKEN_HEADER}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  return {
    token: `${content}.${signToken(config, content).toString('base64url')}`,
    expiresAt,
  };
}

export function verifySellerToken(
  config: AuthConfig,
  token: string,
  now = unixTime(),
): SellerSession {
  if (token.length > 4096 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
    throw new SellerTokenError('INVALID_SESSION');
  }

  const [header, payload, signature] = token.split('.');
  const expected = signToken(config, `${header}.${payload}`);
  const actual = Buffer.from(signature, 'base64url');
  if (
    header !== TOKEN_HEADER ||
    actual.length !== expected.length ||
    actual.toString('base64url') !== signature ||
    !timingSafeEqual(actual, expected)
  ) {
    throw new SellerTokenError('INVALID_SESSION');
  }

  let claims: {
    iss?: unknown;
    sub?: unknown;
    signers?: unknown;
    iat?: unknown;
    exp?: unknown;
    jti?: unknown;
  };
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new SellerTokenError('INVALID_SESSION');
  }

  if (
    claims?.iss !== issuer(config) ||
    typeof claims.sub !== 'string' ||
    !StrKey.isValidEd25519PublicKey(claims.sub) ||
    !Number.isSafeInteger(claims.iat) ||
    (claims.iat as number) > now + CLOCK_SKEW_SECONDS ||
    !Number.isSafeInteger(claims.exp) ||
    (claims.exp as number) - (claims.iat as number) !== config.lifetime ||
    typeof claims.jti !== 'string' ||
    !claims.jti
  ) {
    throw new SellerTokenError('INVALID_SESSION');
  }

  if ((claims.exp as number) <= now) {
    throw new SellerTokenError('EXPIRED_SESSION');
  }

  const signers = Array.isArray(claims.signers)
    ? claims.signers.filter((key): key is string => typeof key === 'string')
    : [claims.sub];

  return { account: claims.sub, signers };
}

export async function exchangeChallengeForToken(
  config: AuthConfig,
  envelope: string,
): Promise<IssuedSellerToken & { account: string; signers: string[] }> {
  const verified = await verifyChallengeAndCollectSigners(config, envelope);
  const now = unixTime();
  pruneConsumed(now);

  if (consumedChallenges.has(verified.id)) {
    throw new AuthError(401, 'CHALLENGE_ALREADY_USED', 'Challenge has already been redeemed');
  }

  const session = issueSellerToken(config, verified.account, verified.signers, now);
  consumedChallenges.set(verified.id, verified.expiresAt);
  return { ...session, account: verified.account, signers: verified.signers };
}
