import * as StellarSdk from '@stellar/stellar-sdk';
import { getConfig } from './env';
import logger from '../utils/log';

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

// Seller account configuration
export const SELLER_PUBLIC_KEY = config.sellerPublicKey;
export const SELLER_SECRET_KEY = config.sellerSecretKey;

// Validate configuration
export const validateStellarConfig = () => {
  if (!SELLER_PUBLIC_KEY || !SELLER_SECRET_KEY) {
    throw new Error('Stellar account keys are not configured properly');
  }

  try {
    StellarSdk.Keypair.fromPublicKey(SELLER_PUBLIC_KEY);
  } catch (error) {
    throw new Error('Invalid SELLER_PUBLIC_KEY');
  }

  try {
    StellarSdk.Keypair.fromSecret(SELLER_SECRET_KEY);
  } catch (error) {
    throw new Error('Invalid SELLER_SECRET_KEY');
  }

  logger.info('Stellar configured', {
    network: STELLAR_NETWORK,
    horizonUrl: STELLAR_HORIZON_URL,
    sellerAccount: SELLER_PUBLIC_KEY,
  });
};

// Helper to get seller keypair
export const getSellerKeypair = () => {
  return StellarSdk.Keypair.fromSecret(SELLER_SECRET_KEY);
};

export default {
  server,
  STELLAR_NETWORK,
  NETWORK_PASSPHRASE,
  SELLER_PUBLIC_KEY,
  validateStellarConfig,
  getSellerKeypair,
};

