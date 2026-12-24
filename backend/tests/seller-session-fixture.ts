/**
 * Seller session tokens for tests that call seller routes.
 *
 * auth.service generates one signer and token secret per test process, so a
 * token issued here is accepted by the app under test in the same process.
 */
import { Networks, StrKey, extractBaseAddress } from '@stellar/stellar-sdk';
import { issueSellerToken, loadAuthConfig, type AuthConfig } from '../src/services/auth.service';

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

/** A session token for the account (a muxed address signs in as its base account). */
export function sellerToken(account: string): string {
  const base = StrKey.isValidMed25519PublicKey(account) ? extractBaseAddress(account) : account;
  return issueSellerToken(sellerAuthConfig(), base).token;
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
