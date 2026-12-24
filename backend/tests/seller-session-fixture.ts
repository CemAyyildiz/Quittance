/**
 * Seller session tokens for tests that call seller routes.
 *
 * auth.service generates one signer and token secret per test process, so a
 * token issued here is accepted by the app under test in the same process.
 */
import { randomUUID } from 'node:crypto';
import { Networks, StrKey, extractBaseAddress } from '@stellar/stellar-sdk';
import {
  hashRefreshToken, issueRefreshToken, issueSellerToken, loadAuthConfig, type AuthConfig,
} from '../src/services/auth.service';
import { memorySessionStore } from '../src/storage/session-store';

/**
 * The passphrase the server signs with (see src/config/stellar.ts), read when
 * a token is issued so tests that set STELLAR_NETWORK before importing the
 * app still agree with it. Importing the config here would load it before
 * those tests set their environment.
 */
function serverNetworkPassphrase(): string {
  const network = (process.env.STELLAR_NETWORK ?? 'TESTNET').trim().toUpperCase();
  if (network === 'LOCAL' && process.env.STELLAR_NETWORK_PASSPHRASE?.trim()) {
    return process.env.STELLAR_NETWORK_PASSPHRASE.trim();
  }
  return network === 'PUBLIC' ? Networks.PUBLIC : Networks.TESTNET;
}

export function sellerAuthConfig(): AuthConfig {
  return loadAuthConfig({ VITEST: 'true' }, serverNetworkPassphrase()) as AuthConfig;
}

/**
 * A session token for the account (a muxed address signs in as its base
 * account). The session is stored the way POST /api/auth/token stores it.
 */
export function sellerToken(account: string): string {
  const base = StrKey.isValidMed25519PublicKey(account) ? extractBaseAddress(account) : account;
  const config = sellerAuthConfig();
  const now = Math.floor(Date.now() / 1000);
  const access = issueSellerToken(config, base, now);
  memorySessionStore().insertSession({
    tokenId: access.tokenId,
    familyId: randomUUID(),
    account: base,
    issuedAt: now,
    expiresAt: access.expiresAt,
    refreshExpiresAt: now + config.refreshLifetime,
    refreshTokenHash: hashRefreshToken(config, issueRefreshToken()),
  });
  return access.token;
}

export function sellerAuthorization(account: string): string {
  return `Bearer ${sellerToken(account)}`;
}

/** Request headers for a seller call: the session, plus a JSON content type when there is a body. */
export function sellerHeaders(account: string | undefined, json = false): Record<string, string> {
  return {
    ...(account ? { Authorization: sellerAuthorization(account) } : {}),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}
