import { Networks } from '@stellar/stellar-sdk';
import { expect, it } from 'vitest';
import { readStellarNetworkConfig } from '../src/config/network-env';

it('defaults to testnet and keeps local configuration on the standalone chain', () => {
  expect(readStellarNetworkConfig({}).passphrase).toBe(Networks.TESTNET);
  expect(readStellarNetworkConfig({
    NODE_ENV: 'development', STELLAR_NETWORK: 'LOCAL', STELLAR_HORIZON_URL: 'http://stellar:8000',
  })).toMatchObject({ passphrase: Networks.STANDALONE, allowHttp: true });
});

it('rejects invalid, conflicting or production-local configurations', () => {
  expect(() => readStellarNetworkConfig({ NODE_ENV: 'production', STELLAR_NETWORK: 'UNKNOWN' }))
    .toThrow('STELLAR_NETWORK');
  expect(() => readStellarNetworkConfig({ STELLAR_HORIZON_URL: 'foo' })).toThrow('STELLAR_HORIZON_URL');
  expect(() => readStellarNetworkConfig({ STELLAR_NETWORK: 'PUBLIC', STELLAR_HORIZON_URL: 'http://localhost' }))
    .toThrow('STELLAR_HORIZON_URL');
  expect(() => readStellarNetworkConfig({ NODE_ENV: 'production', STELLAR_NETWORK: 'LOCAL' }))
    .toThrow('STELLAR_NETWORK');
});
