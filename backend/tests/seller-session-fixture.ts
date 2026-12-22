import { Networks, StrKey, extractBaseAddress } from '@stellar/stellar-sdk';
import { issueSellerToken, loadAuthConfig, type AuthConfig } from '../src/services/auth.service';

const config = loadAuthConfig({ NODE_ENV: 'test' }, Networks.TESTNET) as AuthConfig;

export function sellerAuthorization(account: string) {
  const base = StrKey.isValidMed25519PublicKey(account) ? extractBaseAddress(account) : account;
  return `Bearer ${issueSellerToken(config, base).token}`;
}

export function sellerHeaders(account: string | undefined, json = false): Record<string, string> {
  return {
    ...(account ? { Authorization: sellerAuthorization(account) } : {}),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}
