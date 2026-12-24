import { getPublicConfig } from './config';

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
