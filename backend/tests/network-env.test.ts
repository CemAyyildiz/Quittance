import { expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config/env';

const base = { NODE_ENV: 'development', FRONTEND_URL: 'http://localhost:3000' };

it('defaults to testnet and lets development use the local chain', () => {
  expect(loadConfig(base, { warn: () => {} }).stellarNetwork).toBe('TESTNET');
  const local = loadConfig({ ...base, STELLAR_NETWORK: 'local' }, { warn: () => {} });
  expect(local.stellarNetwork).toBe('LOCAL');
  expect(local.stellarHorizonUrl).toBe('http://localhost:8000');
  expect(
    loadConfig({ ...base, STELLAR_NETWORK: 'LOCAL', STELLAR_HORIZON_URL: 'http://stellar:8000' }, { warn: () => {} })
      .stellarHorizonUrl,
  ).toBe('http://stellar:8000');
});

it('rejects the local chain, unknown networks and plain HTTP Horizon in production', () => {
  const production = {
    ...base,
    NODE_ENV: 'production',
    FRONTEND_URL: 'https://app.example.com',
  };
  for (const env of [
    { ...production, STELLAR_NETWORK: 'LOCAL' },
    { ...production, STELLAR_NETWORK: 'UNKNOWN' },
    { ...production, STELLAR_NETWORK: 'PUBLIC', STELLAR_HORIZON_URL: 'http://horizon.example.com' },
  ]) {
    expect(() => loadConfig(env, { warn: () => {} })).toThrow(ConfigError);
  }
});
