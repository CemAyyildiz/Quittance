import * as StellarSdk from '@stellar/stellar-sdk';
import dotenv from 'dotenv';
import { readStellarNetworkConfig } from './network-env';

dotenv.config();

const config = readStellarNetworkConfig(process.env);
export const STELLAR_NETWORK = config.network;
export const STELLAR_HORIZON_URL = config.endpoint;
export const NETWORK_PASSPHRASE = config.passphrase;
export const server = new StellarSdk.Horizon.Server(config.endpoint, { allowHttp: config.allowHttp });

// Seller account configuration
export const SELLER_PUBLIC_KEY = process.env.SELLER_PUBLIC_KEY || '';
export const SELLER_SECRET_KEY = process.env.SELLER_SECRET_KEY || '';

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

  console.log(`✅ Stellar configured for ${STELLAR_NETWORK}`);
  console.log(`📍 Horizon URL: ${STELLAR_HORIZON_URL}`);
  console.log(`💰 Seller Account: ${SELLER_PUBLIC_KEY}`);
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

