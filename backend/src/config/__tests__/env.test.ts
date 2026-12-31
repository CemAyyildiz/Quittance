import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  CONFIG_KEYS,
  ConfigError,
  databaseSslOptions,
  loadConfig,
  webhookEnabled,
} from '../env';

function expectConfigError(source: Record<string, string>, variables: string[]): ConfigError {
  try {
    loadConfig(source);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    const configError = error as ConfigError;
    for (const variable of variables) {
      expect(configError.variables).toContain(variable);
      expect(configError.message).toContain(variable);
    }
    return configError;
  }
  throw new Error('Expected loadConfig to throw');
}

describe('typed backend config (issue #1318)', () => {
  it('ignores an obsolete seller seed and warns without exposing its value', () => {
    const warnings: string[] = [];
    const config = loadConfig({ SELLER_SECRET_KEY: 'S-private-fixture' }, { warn: (message) => warnings.push(message) });
    expect(config).not.toHaveProperty('sellerSecretKey');
    expect(warnings).toEqual(['SELLER_SECRET_KEY is ignored; Quittance never signs seller payments']);
    expect(warnings.join(' ')).not.toContain('S-private-fixture');
  });

  it('builds a frozen config with safe defaults when nothing is set', () => {
    const config = loadConfig({});
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.email)).toBe(true);
    expect(config.nodeEnv).toBe('development');
    expect(config.profile).toBe('development');
    expect(config.isProduction).toBe(false);
    expect(config.port).toBe(3001);
    expect(config.frontendUrl).toBe('http://localhost:3000');
    expect(config.frontendOrigins).toEqual(['http://localhost:3000']);
    expect(config.redisHost).toBe('localhost');
    expect(config.redisPort).toBe(6379);
    expect(config.stellarNetwork).toBe('TESTNET');
    expect(config.stellarHorizonUrl).toBe('https://horizon-testnet.stellar.org');
    expect(config.allowSimulate).toBe(false);
    expect(config.testMode).toBe(false);
    expect(config.smtp).toBeNull();
    expect(config.databaseUrl).toBeUndefined();
    expect(config.email.maxAttempts).toBe(6);
    expect(config.apiPublicUrl).toBe('http://localhost:3001');
    expect(config.anchorContractId).toBeUndefined();
  });

  it('denies rate limits on Redis failure by default in production', () => {
    expect(loadConfig({}).rateLimitRedisFailurePolicy).toBe('allow');
    expect(loadConfig({ NODE_ENV: 'production', FRONTEND_URL: 'https://app.example.com' }).rateLimitRedisFailurePolicy).toBe('deny');
    expect(loadConfig({ RATE_LIMIT_REDIS_FAILURE_POLICY: 'allow', NODE_ENV: 'production', FRONTEND_URL: 'https://app.example.com' }).rateLimitRedisFailurePolicy).toBe('allow');
    expect(loadConfig({ RATE_LIMIT_REDIS_FAILURE_POLICY: 'deny' }).rateLimitRedisFailurePolicy).toBe('deny');
  });

  it('treats empty strings as unset', () => {
    const config = loadConfig({
      PORT: '',
      DATABASE_URL: '',
      SMTP_HOST: '',
      SMTP_PORT: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      SMTP_FROM: '',
      WEBHOOK_URL: '',
      RECEIPT_ANCHOR_CONTRACT_ID: '',
    });
    expect(config.port).toBe(3001);
    expect(config.databaseUrl).toBeUndefined();
    expect(config.smtp).toBeNull();
    expect(config.webhookUrl).toBeUndefined();
    expect(config.anchorContractId).toBeUndefined();
  });

  it('accepts string ports and rejects malformed or out-of-range values', () => {
    expect(loadConfig({ PORT: '4000' }).port).toBe(4000);
    for (const value of ['0', '65536', '-1', 'abc', '3001abc']) {
      const error = expectConfigError({ PORT: value }, ['PORT']);
      expect(error.message).not.toContain(value);
    }
  });

  it('reports every invalid variable by name and never prints values', () => {
    const error = expectConfigError(
      {
        PORT: 'not-a-number',
        SELLER_RATE_LIMIT_MAX: 'abc',
        REDIS_PORT: '99999',
        ALLOW_SIMULATE: 'maybe',
      },
      ['PORT', 'SELLER_RATE_LIMIT_MAX', 'REDIS_PORT', 'ALLOW_SIMULATE'],
    );
    expect(error.message).not.toContain('not-a-number');
    expect(error.message).not.toContain('maybe');
  });

  it('rejects partial SMTP settings and accepts all-or-none', () => {
    expectConfigError({ SMTP_HOST: 'smtp.example.com', SMTP_PORT: '587' }, [
      'SMTP_USER',
      'SMTP_PASS',
      'SMTP_FROM',
    ]);
    const all = loadConfig({
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: '587',
      SMTP_USER: 'user',
      SMTP_PASS: 'pass',
      SMTP_FROM: 'Quittance <invoices@example.com>',
      SMTP_SECURE: 'true',
    });
    expect(all.smtp).toEqual({
      host: 'smtp.example.com',
      port: 587,
      secure: true,
      user: 'user',
      pass: 'pass',
      from: 'Quittance <invoices@example.com>',
    });
    expect(loadConfig({}).smtp).toBeNull();
  });

  it('requires a minimum webhook secret length when a webhook URL is set', () => {
    expectConfigError({ WEBHOOK_URL: 'https://hooks.example.com/q' }, ['WEBHOOK_SECRET']);
    expectConfigError(
      { WEBHOOK_URL: 'https://hooks.example.com/q', WEBHOOK_SECRET: 'short' },
      ['WEBHOOK_SECRET'],
    );
    const config = loadConfig({
      WEBHOOK_URL: 'https://hooks.example.com/q',
      WEBHOOK_SECRET: 'a-strong-secret-value',
    });
    expect(webhookEnabled(config)).toBe(true);
    expect(loadConfig({ WEBHOOK_SECRET: 'a-strong-secret-value' }).webhookUrl).toBeUndefined();
  });

  it('enforces production safety rules and names each unsafe variable', () => {
    const error = expectConfigError(
      {
        NODE_ENV: 'production',
        FRONTEND_URL: 'http://localhost:3000',
        ALLOW_SIMULATE: 'true',
        TEST_MODE: 'true',
        WEBHOOK_URL: 'https://hooks.example.com/q',
        WEBHOOK_SECRET: 'short',
      },
      ['FRONTEND_URL', 'ALLOW_SIMULATE', 'TEST_MODE', 'WEBHOOK_SECRET'],
    );
    expect(error.message).not.toContain('http://localhost:3000');
    expect(error.message).not.toContain('short');

    expectConfigError(
      { NODE_ENV: 'production', FRONTEND_URL: 'https://localhost:3000' },
      ['FRONTEND_URL'],
    );
    expectConfigError(
      { NODE_ENV: 'production', FRONTEND_URL: 'http://app.example.com' },
      ['FRONTEND_URL'],
    );
  });

  it('requires API_PUBLIC_URL in production when SMTP is configured', () => {
    const smtp = {
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: '587',
      SMTP_USER: 'user',
      SMTP_PASS: 'pass',
      SMTP_FROM: 'Quittance <invoices@example.com>',
    };
    expectConfigError(
      { NODE_ENV: 'production', FRONTEND_URL: 'https://app.example.com', ...smtp },
      ['API_PUBLIC_URL'],
    );
    const config = loadConfig({
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://app.example.com',
      API_PUBLIC_URL: 'https://api.example.com',
      ...smtp,
    });
    expect(config.smtp).not.toBeNull();
  });

  it('accepts a safe production profile', () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://app.example.com',
      ALLOW_SIMULATE: 'false',
      TEST_MODE: 'false',
    });
    expect(config.isProduction).toBe(true);
    expect(config.profile).toBe('production');
    expect(config.allowSimulate).toBe(false);
    expect(config.frontendUrl).toBe('https://app.example.com');
  });

  it('produces verified database TLS options in production with an optional CA', () => {
    const dev = loadConfig({});
    expect(databaseSslOptions(dev)).toBe(false);
    const prod = loadConfig({
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://app.example.com',
      DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/quittance',
    });
    expect(databaseSslOptions(prod)).toEqual({ rejectUnauthorized: true });
    const withCa = loadConfig({
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://app.example.com',
      DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/quittance',
      DATABASE_SSL_CA: '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----',
    });
    expect(databaseSslOptions(withCa)).toEqual({
      rejectUnauthorized: true,
      ca: '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----',
    });
  });

  it('accepts the legacy anchor variable with a deprecation warning and prefers the new name', () => {
    const warnings: string[] = [];
    const legacy = loadConfig(
      { ANCHOR_CONTRACT_ID: 'CALEGACY' },
      { warn: (message) => warnings.push(message) },
    );
    expect(legacy.anchorContractId).toBe('CALEGACY');
    expect(warnings.join(' ')).toContain('ANCHOR_CONTRACT_ID');
    expect(warnings.join(' ')).toContain('RECEIPT_ANCHOR_CONTRACT_ID');
    expect(warnings.join(' ')).not.toContain('CALEGACY');

    warnings.length = 0;
    const both = loadConfig(
      { RECEIPT_ANCHOR_CONTRACT_ID: 'CANEW', ANCHOR_CONTRACT_ID: 'CALEGACY' },
      { warn: (message) => warnings.push(message) },
    );
    expect(both.anchorContractId).toBe('CANEW');
    expect(warnings).toEqual([]);
  });

  it('switches test-only behaviour with an explicit flag rather than NODE_ENV alone', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).testMode).toBe(false);
    expect(loadConfig({ NODE_ENV: 'test', TEST_MODE: 'true' }).testMode).toBe(true);
  });

  it('lists exactly the schema keys in all three example env files', () => {
    const files = [
      resolve(__dirname, '../../../env.mvp.example'),
      resolve(__dirname, '../../../env.example.txt'),
      resolve(__dirname, '../../../../deploy/backend.env.example'),
    ];
    const schemaKeys = [...CONFIG_KEYS].sort();
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const keys = [...new Set([...text.matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]))].sort();
      expect(keys, file).toEqual(schemaKeys);
    }
  });
});
