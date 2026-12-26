import { getPublicConfig } from './config';

/** Network passphrases published in /.well-known/stellar.toml. */
export const NETWORK_PASSPHRASES: Record<string, string> = {
  TESTNET: 'Test SDF Network ; September 2015',
  PUBLIC: 'Public Global Stellar Network ; September 2015',
  LOCAL: 'Standalone Network ; February 2017',
};

/**
 * Build the stellar.toml served at /.well-known/stellar.toml from the
 * validated public configuration. URI_REQUEST_SIGNING_KEY is published only
 * when configured; its absence simply means the deployment does not sign URIs.
 */
export const buildStellarToml = (config: {
  network: string;
  sep7SigningKey?: string;
}): string => {
  const passphrase =
    NETWORK_PASSPHRASES[config.network] ?? NETWORK_PASSPHRASES.TESTNET;
  const lines = [`NETWORK_PASSPHRASE="${passphrase}"`];
  if (config.sep7SigningKey) {
    lines.push(`URI_REQUEST_SIGNING_KEY="${config.sep7SigningKey}"`);
  }
  return `${lines.join('\n')}\n`;
};

/**
 * Asks the API whether the asset's issuer publishes it in its stellar.toml and
 * returns the verified home domain, or null. The API does the fetching (HTTPS
 * only, size and time limits, cached): the browser never connects to an issuer's
 * domain, which keeps `connect-src` closed and the payer's IP address private.
 */
export const loadAssetIssuerDomain = async (
  assetCode: string,
  issuer: string
): Promise<string | null> => {
  if (assetCode === 'XLM' || !issuer) {
    return null;
  }

  const { apiUrl } = getPublicConfig();
  const query = new URLSearchParams({ code: assetCode, issuer });
  const response = await fetch(`${apiUrl}/assets/issuer-domain?${query}`);
  if (!response.ok) {
    throw new Error(`Failed to verify the asset issuer (${response.status})`);
  }

  const body = (await response.json()) as { data?: { domain?: string | null } };
  return body.data?.domain ?? null;
};
