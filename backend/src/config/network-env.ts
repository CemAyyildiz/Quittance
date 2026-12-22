import { Networks } from '@stellar/stellar-sdk';

export function readStellarNetworkConfig(env: NodeJS.ProcessEnv) {
  const network = env.STELLAR_NETWORK?.trim().toUpperCase() || 'TESTNET';
  const known = network === 'TESTNET' || network === 'PUBLIC' || network === 'LOCAL';
  if (!known && env.NODE_ENV === 'production') {
    throw new Error('STELLAR_NETWORK must be TESTNET, PUBLIC, or LOCAL');
  }
  // Keep unknown values visible to the health route in development.
  const passphrase = network === 'PUBLIC' ? Networks.PUBLIC
    : network === 'LOCAL' ? Networks.STANDALONE : Networks.TESTNET;
  const endpoint = env.STELLAR_HORIZON_URL?.trim() ||
    (network === 'PUBLIC' ? 'https://horizon.stellar.org'
      : network === 'LOCAL' ? 'http://localhost:8000' : 'https://horizon-testnet.stellar.org');

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('STELLAR_HORIZON_URL must be a valid URL');
  }
  if (url.protocol !== 'https:' && !(network === 'LOCAL' && url.protocol === 'http:')) {
    throw new Error('STELLAR_HORIZON_URL requires HTTPS outside the local network');
  }
  if (network === 'LOCAL' && env.NODE_ENV === 'production') {
    throw new Error('STELLAR_NETWORK=LOCAL requires a development server');
  }
  return { network, passphrase, endpoint, allowHttp: network === 'LOCAL' };
}
