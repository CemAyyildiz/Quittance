import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TUNNEL_HOST_SUFFIXES,
  assertValid,
  resolveProfile,
  validatePublicConfig,
} from '../publicConfig';
import { getPublicConfig, getPublicConfigErrors, getServerApiUrl } from '../config';

const prod = {
  NODE_ENV: 'production',
  NEXT_PUBLIC_API_URL: 'https://api.example.com/api',
  NEXT_PUBLIC_APP_URL: 'https://app.example.com',
  NEXT_PUBLIC_STELLAR_NETWORK: 'TESTNET',
};

const variables = (env: Record<string, string | undefined>) =>
  validatePublicConfig(env).errors.map((e) => e.variable);

describe('resolveProfile', () => {
  it('is development unless NODE_ENV is production', () => {
    expect(resolveProfile({})).toBe('development');
    expect(resolveProfile({ NODE_ENV: 'test' })).toBe('development');
    expect(resolveProfile({ NODE_ENV: 'development', VERCEL_ENV: 'preview' })).toBe('development');
  });

  it('is preview only for a production build on a Vercel preview', () => {
    expect(resolveProfile({ NODE_ENV: 'production', VERCEL_ENV: 'preview' })).toBe('preview');
    expect(resolveProfile({ NODE_ENV: 'production', VERCEL_ENV: 'production' })).toBe('production');
    expect(resolveProfile({ NODE_ENV: 'production' })).toBe('production');
  });
});

describe('production profile', () => {
  it('accepts a complete, safe configuration', () => {
    const { errors, config } = validatePublicConfig(prod);
    expect(errors).toEqual([]);
    expect(config).toMatchObject({
      profile: 'production',
      apiUrl: 'https://api.example.com/api',
      appUrl: 'https://app.example.com',
      network: 'TESTNET',
      horizonUrl: 'https://horizon-testnet.stellar.org',
      useMock: false,
    });
  });

  it('requires the API URL, the app URL and the network, and names each', () => {
    expect(variables({ NODE_ENV: 'production' })).toEqual([
      'NEXT_PUBLIC_API_URL',
      'NEXT_PUBLIC_APP_URL',
      'NEXT_PUBLIC_STELLAR_NETWORK',
    ]);
  });

  it('treats an empty or whitespace API URL as missing', () => {
    expect(variables({ ...prod, NEXT_PUBLIC_API_URL: '' })).toEqual(['NEXT_PUBLIC_API_URL']);
    expect(variables({ ...prod, NEXT_PUBLIC_API_URL: '   ' })).toEqual(['NEXT_PUBLIC_API_URL']);
  });

  it.each([
    'http://localhost:3001/api',
    'https://localhost/api',
    'https://127.0.0.1/api',
    'https://127.5.6.7/api',
    'https://0.0.0.0/api',
    'https://[::1]/api',
    'https://app.localhost/api',
  ])('rejects the loopback URL %s', (url) => {
    const { errors } = validatePublicConfig({ ...prod, NEXT_PUBLIC_API_URL: url });
    expect(errors.map((e) => e.variable)).toContain('NEXT_PUBLIC_API_URL');
    expect(errors.some((e) => /loopback|https/.test(e.message))).toBe(true);
  });

  it('rejects plain http', () => {
    const { errors } = validatePublicConfig({
      ...prod,
      NEXT_PUBLIC_API_URL: 'http://api.example.com/api',
    });
    expect(errors).toEqual([
      { variable: 'NEXT_PUBLIC_API_URL', message: 'must use https:// in production' },
    ]);
  });

  it.each(TUNNEL_HOST_SUFFIXES)('rejects a quick-tunnel host ending in %s', (suffix) => {
    for (const name of ['NEXT_PUBLIC_API_URL', 'NEXT_PUBLIC_APP_URL']) {
      const { errors } = validatePublicConfig({ ...prod, [name]: `https://random-words${suffix}` });
      expect(errors.map((e) => e.variable)).toEqual([name]);
      expect(errors[0].message).toMatch(/quick-tunnel/);
    }
  });

  it('does not mistake a lookalike host for a tunnel or loopback host', () => {
    const suffix = TUNNEL_HOST_SUFFIXES[0].slice(1);
    expect(
      variables({ ...prod, NEXT_PUBLIC_API_URL: `https://not-${suffix}.example.com/api` }),
    ).toEqual([]);
    expect(variables({ ...prod, NEXT_PUBLIC_API_URL: 'https://localhost.example.com/api' })).toEqual(
      [],
    );
  });

  it('strips trailing slashes from every URL', () => {
    const { config } = validatePublicConfig({
      ...prod,
      NEXT_PUBLIC_API_URL: 'https://api.example.com/api///',
      NEXT_PUBLIC_APP_URL: 'https://app.example.com/',
      NEXT_PUBLIC_HORIZON_URL: 'https://horizon.example.com/',
    });
    expect(config.apiUrl).toBe('https://api.example.com/api');
    expect(config.appUrl).toBe('https://app.example.com');
    expect(config.horizonUrl).toBe('https://horizon.example.com');
  });

  it('defaults the Soroban RPC on testnet only and requires https for an explicit one', () => {
    expect(validatePublicConfig(prod).config.sorobanRpcUrl).toBe('https://soroban-testnet.stellar.org');
    expect(
      validatePublicConfig({ ...prod, NEXT_PUBLIC_STELLAR_NETWORK: 'PUBLIC' }).config.sorobanRpcUrl,
    ).toBe('');
    expect(
      validatePublicConfig({ ...prod, NEXT_PUBLIC_SOROBAN_RPC_URL: 'https://rpc.example.com/' }).config
        .sorobanRpcUrl,
    ).toBe('https://rpc.example.com');
    expect(variables({ ...prod, NEXT_PUBLIC_SOROBAN_RPC_URL: 'http://rpc.example.com' })).toEqual([
      'NEXT_PUBLIC_SOROBAN_RPC_URL',
    ]);
  });

  it('rejects values that are not URLs or not http(s)', () => {
    expect(variables({ ...prod, NEXT_PUBLIC_API_URL: 'api.example.com/api' })).toEqual([
      'NEXT_PUBLIC_API_URL',
    ]);
    expect(variables({ ...prod, NEXT_PUBLIC_API_URL: 'ftp://api.example.com' })).toEqual([
      'NEXT_PUBLIC_API_URL',
    ]);
  });

  it('rejects an unknown network and accepts lowercase and padded ids', () => {
    expect(variables({ ...prod, NEXT_PUBLIC_STELLAR_NETWORK: 'MAINNET' })).toEqual([
      'NEXT_PUBLIC_STELLAR_NETWORK',
    ]);
    expect(validatePublicConfig({ ...prod, NEXT_PUBLIC_STELLAR_NETWORK: ' public ' }).config.network).toBe(
      'PUBLIC',
    );
  });

  it('defaults Horizon to the configured network and requires https for an explicit one', () => {
    expect(
      validatePublicConfig({ ...prod, NEXT_PUBLIC_STELLAR_NETWORK: 'PUBLIC' }).config.horizonUrl,
    ).toBe('https://horizon.stellar.org');
    expect(variables({ ...prod, NEXT_PUBLIC_HORIZON_URL: 'http://horizon.example.com' })).toEqual([
      'NEXT_PUBLIC_HORIZON_URL',
    ]);
  });

  it('rejects the mock API and malformed flags', () => {
    expect(variables({ ...prod, NEXT_PUBLIC_USE_MOCK: 'true' })).toEqual(['NEXT_PUBLIC_USE_MOCK']);
    expect(variables({ ...prod, NEXT_PUBLIC_USE_MOCK: 'yes' })).toEqual(['NEXT_PUBLIC_USE_MOCK']);
    expect(validatePublicConfig({ ...prod, NEXT_PUBLIC_USE_MOCK: 'false' }).config.useMock).toBe(false);
  });

  it('checks the feedback email only when it is set', () => {
    expect(variables({ ...prod, NEXT_PUBLIC_FEEDBACK_EMAIL: '' })).toEqual([]);
    expect(variables({ ...prod, NEXT_PUBLIC_FEEDBACK_EMAIL: 'team@example.com' })).toEqual([]);
    expect(variables({ ...prod, NEXT_PUBLIC_FEEDBACK_EMAIL: 'not an email' })).toEqual([
      'NEXT_PUBLIC_FEEDBACK_EMAIL',
    ]);
  });

  it('reports every invalid variable at once', () => {
    const errors = validatePublicConfig({
      NODE_ENV: 'production',
      NEXT_PUBLIC_API_URL: 'http://localhost:3001/api',
      NEXT_PUBLIC_APP_URL: '',
      NEXT_PUBLIC_STELLAR_NETWORK: 'NOPE',
      NEXT_PUBLIC_USE_MOCK: 'true',
    }).errors;
    expect([...new Set(errors.map((e) => e.variable))]).toEqual([
      'NEXT_PUBLIC_API_URL',
      'NEXT_PUBLIC_APP_URL',
      'NEXT_PUBLIC_STELLAR_NETWORK',
      'NEXT_PUBLIC_USE_MOCK',
    ]);
  });

  it('never falls back to a hosted default for a missing API URL', () => {
    expect(validatePublicConfig({ NODE_ENV: 'production' }).config.apiUrl).toBe('');
  });
});

describe('preview profile', () => {
  const preview = { NODE_ENV: 'production', VERCEL_ENV: 'preview' };

  it('does not fail a build that has no project secrets', () => {
    const { errors, config } = validatePublicConfig(preview);
    expect(errors).toEqual([]);
    expect(config.profile).toBe('preview');
    expect(config.apiUrl).toBe('');
    expect(config.network).toBe('TESTNET');
  });

  it("serves pay links from the preview host when the app URL is not set", () => {
    expect(validatePublicConfig({ ...preview, VERCEL_URL: 'quittance-git-x.vercel.app' }).config.appUrl).toBe(
      'https://quittance-git-x.vercel.app',
    );
  });

  it('may point at a staging API and accepts it without production rules', () => {
    const { errors, config } = validatePublicConfig({
      ...preview,
      NEXT_PUBLIC_API_URL: 'http://staging.internal:3001/api/',
    });
    expect(errors).toEqual([]);
    expect(config.apiUrl).toBe('http://staging.internal:3001/api');
  });

  it('still rejects malformed values and the mock API', () => {
    expect(variables({ ...preview, NEXT_PUBLIC_API_URL: 'nope' })).toEqual(['NEXT_PUBLIC_API_URL']);
    expect(variables({ ...preview, NEXT_PUBLIC_USE_MOCK: 'true' })).toEqual(['NEXT_PUBLIC_USE_MOCK']);
    expect(variables({ ...preview, NEXT_PUBLIC_STELLAR_NETWORK: 'x' })).toEqual([
      'NEXT_PUBLIC_STELLAR_NETWORK',
    ]);
  });
});

describe('development profile', () => {
  it('supplies loopback defaults so `next dev` works with no environment', () => {
    const { errors, config } = validatePublicConfig({ NODE_ENV: 'development' });
    expect(errors).toEqual([]);
    expect(config).toMatchObject({
      profile: 'development',
      apiUrl: 'http://localhost:3001/api',
      appUrl: 'http://localhost:3000',
      network: 'TESTNET',
    });
  });

  it('allows loopback URLs and the mock API', () => {
    const { errors, config } = validatePublicConfig({
      NODE_ENV: 'development',
      NEXT_PUBLIC_API_URL: 'http://127.0.0.1:4000/api',
      NEXT_PUBLIC_USE_MOCK: 'true',
    });
    expect(errors).toEqual([]);
    expect(config.useMock).toBe(true);
  });

  it('still rejects a malformed URL', () => {
    expect(variables({ NODE_ENV: 'development', NEXT_PUBLIC_API_URL: 'nope' })).toEqual([
      'NEXT_PUBLIC_API_URL',
    ]);
  });
});

describe('server API URL', () => {
  it('is checked as a URL but is not held to production rules', () => {
    expect(variables({ ...prod, QUITTANCE_SERVER_API_URL: 'http://api.internal:3001/api' })).toEqual([]);
    expect(variables({ ...prod, QUITTANCE_SERVER_API_URL: 'api.internal' })).toEqual([
      'QUITTANCE_SERVER_API_URL',
    ]);
  });
});

describe('assertValid', () => {
  it('does nothing without errors', () => {
    expect(() => assertValid([], 'production')).not.toThrow();
  });

  it('throws one error naming every invalid variable', () => {
    const { errors } = validatePublicConfig({ NODE_ENV: 'production' });
    expect(() => assertValid(errors, 'production')).toThrow(/NEXT_PUBLIC_API_URL[\s\S]*NEXT_PUBLIC_APP_URL/);
    expect(() => assertValid(errors, 'production')).toThrow(/production profile/);
  });
});

describe('getPublicConfig (reads process.env on each call)', () => {
  const keys = [
    'NEXT_PUBLIC_API_URL',
    'NEXT_PUBLIC_APP_URL',
    'NEXT_PUBLIC_STELLAR_NETWORK',
    'NEXT_PUBLIC_HORIZON_URL',
    'NEXT_PUBLIC_SOROBAN_RPC_URL',
    'NEXT_PUBLIC_USE_MOCK',
    'NEXT_PUBLIC_FEEDBACK_EMAIL',
    'NEXT_PUBLIC_DEPLOY_PROFILE',
    'QUITTANCE_SERVER_API_URL',
  ];
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    vi.unstubAllEnvs();
  });

  it('uses the development defaults under test', () => {
    expect(getPublicConfig()).toMatchObject({
      profile: 'development',
      apiUrl: 'http://localhost:3001/api',
      appUrl: 'http://localhost:3000',
      network: 'TESTNET',
      useMock: false,
    });
    expect(getPublicConfigErrors()).toEqual([]);
  });

  it('follows changes to the environment', () => {
    process.env.NEXT_PUBLIC_STELLAR_NETWORK = ' public ';
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.example.com/';
    expect(getPublicConfig().network).toBe('PUBLIC');
    expect(getPublicConfig().appUrl).toBe('https://app.example.com');
  });

  it('only enables the mock API in development', () => {
    process.env.NEXT_PUBLIC_USE_MOCK = 'true';
    expect(getPublicConfig().useMock).toBe(true);
    vi.stubEnv('NODE_ENV', 'production');
    expect(getPublicConfig().useMock).toBe(false);
  });

  it('recognizes the preview profile recorded by the build', () => {
    vi.stubEnv('NODE_ENV', 'production');
    process.env.NEXT_PUBLIC_DEPLOY_PROFILE = 'preview';
    expect(getPublicConfig().profile).toBe('preview');
  });

  it('prefers the server-only API URL for server-side requests', () => {
    process.env.NEXT_PUBLIC_API_URL = 'https://api.example.com/api';
    expect(getServerApiUrl()).toBe('https://api.example.com/api');
    process.env.QUITTANCE_SERVER_API_URL = 'http://api.internal:3001/api/';
    expect(getServerApiUrl()).toBe('http://api.internal:3001/api');
  });
});
