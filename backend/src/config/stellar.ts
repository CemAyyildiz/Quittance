import * as StellarSdk from '@stellar/stellar-sdk';
import { getConfig } from './env';

const config = getConfig();

// Unknown network values remain visible to health reporting and must never
// silently select the public network.
export const STELLAR_NETWORK = config.stellarNetwork;
export const STELLAR_HORIZON_URL = config.stellarHorizonUrl;

// A custom passphrase is honoured only for a LOCAL network, so a stray value
// can never make TESTNET or PUBLIC verify against the wrong network.
export const NETWORK_PASSPHRASE =
  (STELLAR_NETWORK === 'LOCAL' ? process.env.STELLAR_NETWORK_PASSPHRASE?.trim() : undefined) ||
  (STELLAR_NETWORK === 'PUBLIC'
    ? StellarSdk.Networks.PUBLIC
    : STELLAR_NETWORK === 'LOCAL'
      ? StellarSdk.Networks.STANDALONE
      : StellarSdk.Networks.TESTNET);

// Stellar server instance
export const server = new StellarSdk.Horizon.Server(STELLAR_HORIZON_URL, {
  allowHttp: STELLAR_NETWORK === 'LOCAL',
});

export default {
  server,
  STELLAR_NETWORK,
  NETWORK_PASSPHRASE,
};
