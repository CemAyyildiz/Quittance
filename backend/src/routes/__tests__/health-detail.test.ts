import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import express, { Express } from 'express';
import type { Server } from 'http';

vi.mock('../../services/stellar.service', () => ({
  default: {
    checkHorizonHealth: vi.fn(),
  },
}));

import healthDetailRouter from '../health-detail';
import stellarService from '../../services/stellar.service';

const checkHorizonHealth = vi.mocked(stellarService.checkHorizonHealth);

describe('GET /health/detail', () => {
  let server: Server;

  /**
   * Boot a real Express app mounting the health-detail router on an ephemeral
   * port. Uses HTTP + fetch (Node >= 18) so no supertest dependency is needed
   * and no real DB/Redis is touched.
   */
  async function request(): Promise<{ status: number; body: any }> {
    const app: Express = express();
    app.use(healthDetailRouter);

    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });

    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const res = await fetch(`http://127.0.0.1:${port}/health/detail`);
    const body = await res.json();
    return { status: res.status, body };
  }

  beforeEach(() => {
    checkHorizonHealth.mockResolvedValue({
      reachable: true,
      latestLedger: 5_432_100,
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    checkHorizonHealth.mockReset();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      server = undefined as unknown as Server;
    }
  });

  it('returns the full health-detail JSON response shape when Horizon is up', async () => {
    const { status, body } = await request();

    expect(status).toBe(200);
    expect(body).toMatchObject({
      status: 'ok',
      horizonReachable: true,
      network: expect.any(String),
      latestLedger: 5_432_100,
      timestamp: expect.any(String),
      uptime: {
        seconds: expect.any(Number),
        human: expect.any(String),
      },
    });

    // timestamp should be a valid ISO-8601 string
    expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);

    // uptime.seconds must be a non-negative integer and uptime.human derived from it
    expect(Number.isInteger(body.uptime.seconds)).toBe(true);
    expect(body.uptime.seconds).toBeGreaterThanOrEqual(0);
  });

  it('returns 503 and keeps response available when Horizon is unreachable', async () => {
    checkHorizonHealth.mockResolvedValue({ reachable: false });

    const { status, body } = await request();

    expect(status).toBe(503);
    expect(body.status).toBe('error');
    expect(body.horizonReachable).toBe(false);
    expect(body.network).toBe('TESTNET');
    expect(body.message).toBe('Horizon unreachable');
    expect(body.latestLedger).toBeUndefined();
  });

  it('returns 503 when the Horizon probe throws or times out', async () => {
    checkHorizonHealth.mockRejectedValue(new Error('Horizon timeout'));

    const { status, body } = await request();

    expect(status).toBe(503);
    expect(body.status).toBe('error');
    expect(body.horizonReachable).toBe(false);
    expect(body.message).toBe('Horizon unreachable');
  });

  it('does not leak DATABASE_URL, secrets, seeds, or webhook signing keys when Horizon is up or down', async () => {
    const secretFixture = {
      DATABASE_URL: 'postgres://quittance:db-pass-secret@db.internal:5432/quittance',
      SELLER_SECRET_KEY: 'SSECRETVALUE1234567890',
      STELLAR_SECRET: 'another-stellar-secret',
      STELLAR_SEED: 'stellar-seed-phrase-fixture',
      WEBHOOK_SECRET: 'whsec_signing_key_fixture',
      WEBHOOK_SIGNING_KEY: 'webhook-signing-key-fixture',
      STELLAR_HORIZON_URL: 'https://user:horizon-pass@horizon.example.com',
    };
    for (const [key, value] of Object.entries(secretFixture)) {
      vi.stubEnv(key, value);
    }

    for (const reachable of [true, false]) {
      checkHorizonHealth.mockResolvedValueOnce(
        reachable ? { reachable: true, latestLedger: 5_432_100 } : { reachable: false },
      );

      const { status, body } = await request();
      expect(status).toBe(reachable ? 200 : 503);
      expect(body.horizonReachable).toBe(reachable);

      const serialized = JSON.stringify(body);
      for (const [key, value] of Object.entries(secretFixture)) {
        expect(serialized).not.toContain(value);
        expect(body).not.toHaveProperty(key);
      }
      expect(body).not.toHaveProperty('databaseUrl');
      expect(body).not.toHaveProperty('secret');
      expect(body).not.toHaveProperty('seed');
      expect(body).not.toHaveProperty('webhookSecret');
      expect(body).not.toHaveProperty('webhookSigningKey');
      expect(body).not.toHaveProperty('horizonUrl');
    }
  });

  it('omits missing optional secrets instead of returning empty secret fields', async () => {
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('WEBHOOK_SECRET', '');
    vi.stubEnv('SELLER_SECRET_KEY', '');
    vi.stubEnv('STELLAR_SEED', '');

    const { status, body } = await request();

    expect(status).toBe(200);
    const keys = Object.keys(body);
    expect(keys.some((key) => /secret|seed|database|webhook|signing/i.test(key))).toBe(false);
  });

  it('honors STELLAR_NETWORK env var for the network field', async () => {
    vi.stubEnv('STELLAR_NETWORK', 'PUBLIC');

    const { body } = await request();

    expect(body.network).toBe('PUBLIC');
    expect(body.networkStatus).toBe('configured');
    expect(body.horizonStatus).toBe('configured');
  });

  it('defaults network to TESTNET when STELLAR_NETWORK is unset', async () => {
    vi.stubEnv('STELLAR_NETWORK', '');

    const { body } = await request();

    // Empty string is falsy, so the route falls back to TESTNET
    expect(body.network).toBe('TESTNET');
  });

  it('reports an unknown network as invalid without probing Horizon', async () => {
    vi.stubEnv('STELLAR_NETWORK', 'LOCALNET');
    vi.stubEnv('STELLAR_HORIZON_URL', '');

    const { status, body } = await request();

    expect(status).toBe(503);
    expect(body.status).toBe('error');
    expect(body.network).toBe('INVALID');
    expect(body.networkStatus).toBe('invalid');
    expect(body.horizonStatus).toBe('not configured');
    expect(checkHorizonHealth).not.toHaveBeenCalled();
  });

  it('exposes NODE_ENV via the environment field', async () => {
    vi.stubEnv('NODE_ENV', 'test');

    const { body } = await request();

    expect(body.environment).toBe('test');
  });

  it('reports the service name and version', async () => {
    const { body } = await request();

    expect(body.service).toBe('Quittance API');
    expect(body.version).toBe('1.0.0');
  });

  it('exposes the health and detail endpoint paths', async () => {
    const { body } = await request();

    expect(body.endpoints).toEqual({
      health: '/api/health',
      detail: '/api/health/detail',
    });
  });
});
