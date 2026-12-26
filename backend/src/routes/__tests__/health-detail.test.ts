import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import express, { Express } from 'express';
import type { Server } from 'http';

vi.mock('../../services/stellar.service', () => ({
  default: {
    checkHorizonHealth: vi.fn(),
  },
}));
vi.mock('../../services/soroban-rpc.service', () => ({
  default: { checkHealth: vi.fn() },
}));

import healthDetailRouter from '../health-detail';
import stellarService from '../../services/stellar.service';
import { setConfigForTests } from '../../config/env';
import sorobanRpcService from '../../services/soroban-rpc.service';
import ttlKeeper from '../../services/ttl-keeper.service';
import memoryStorage from '../../storage/memory-storage';

const checkHorizonHealth = vi.mocked(stellarService.checkHorizonHealth);
const checkSorobanRpcHealth = vi.mocked(sorobanRpcService.checkHealth);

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
      coreLatestLedger: 5_432_102,
      historyLatestLedger: 5_432_100,
      ledgerGap: 2,
      latestLedgerClosedAt: new Date().toISOString(),
      latestLedgerAgeSeconds: 0,
      stale: false,
    });
    checkSorobanRpcHealth.mockResolvedValue({ configured: true, reachable: true, latestLedger: 7_654_321 });
  });

  it('returns 503 and explains the observed ledger lag when Horizon is stale', async () => {
    checkHorizonHealth.mockResolvedValue({
      reachable: true,
      latestLedger: 5_432_100,
      coreLatestLedger: 5_432_120,
      historyLatestLedger: 5_432_100,
      ledgerGap: 20,
      latestLedgerClosedAt: new Date(Date.now() - 120_000).toISOString(),
      latestLedgerAgeSeconds: 120,
      stale: true,
    });
    const { status, body } = await request();
    expect(status).toBe(503);
    expect(body.message).toBe('Horizon ledger is stale');
    expect(body.horizonFreshness).toMatchObject({ ledgerGap: 20, latestLedgerAgeSeconds: 120, stale: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    setConfigForTests({});
    ttlKeeper.clearHealthCache();
    checkHorizonHealth.mockReset();
    checkSorobanRpcHealth.mockReset();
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
      network: expect.any(String),
      latestLedger: 5_432_100,
      sorobanRpc: { configured: true, reachable: true, latestLedger: 7_654_321 },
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

  it('reports Soroban RPC as unconfigured without failing Horizon health', async () => {
    checkSorobanRpcHealth.mockResolvedValue({ configured: false, reachable: false });
    const { status, body } = await request();
    expect(status).toBe(200);
    expect(body.sorobanRpc).toEqual({ configured: false, reachable: false });
  });

  it('returns 503 when Horizon is unreachable', async () => {
    checkHorizonHealth.mockResolvedValue({ reachable: false });

    const { status, body } = await request();

    expect(status).toBe(503);
    expect(body.status).toBe('error');
    expect(body.message).toBe('Horizon unreachable');
    expect(body.latestLedger).toBeUndefined();
  });

  it('returns 503 when the Horizon probe times out', async () => {
    checkHorizonHealth.mockResolvedValue({ reachable: false });

    const { status, body } = await request();

    expect(status).toBe(503);
    expect(body.message).toBe('Horizon unreachable');
  });

  it('does not leak secrets in the response', async () => {
    setConfigForTests({ SELLER_SECRET_KEY: 'SSECRETVALUE' });

    const { body } = await request();
    const serialized = JSON.stringify(body);

    expect(serialized).not.toContain('SSECRETVALUE');
    expect(serialized).not.toContain('another-secret');
    expect(body).not.toHaveProperty('SELLER_SECRET_KEY');
    expect(body).not.toHaveProperty('secret');
  });

  it('honors STELLAR_NETWORK env var for the network field', async () => {
    setConfigForTests({ STELLAR_NETWORK: 'PUBLIC' });

    const { body } = await request();

    expect(body.network).toBe('PUBLIC');
    expect(body.networkStatus).toBe('configured');
    expect(body.horizonStatus).toBe('configured');
  });

  it('defaults network to TESTNET when STELLAR_NETWORK is unset', async () => {
    setConfigForTests({ STELLAR_NETWORK: '' });

    const { body } = await request();

    // Empty string is falsy, so the route falls back to TESTNET
    expect(body.network).toBe('TESTNET');
  });

  it('reports an unknown network as invalid without probing Horizon', async () => {
    setConfigForTests({ STELLAR_NETWORK: 'LOCALNET', STELLAR_HORIZON_URL: '' });

    const { status, body } = await request();

    expect(status).toBe(503);
    expect(body.status).toBe('error');
    expect(body.network).toBe('INVALID');
    expect(body.networkStatus).toBe('invalid');
    expect(body.horizonStatus).toBe('not configured');
    expect(checkHorizonHealth).not.toHaveBeenCalled();
  });

  it('exposes NODE_ENV via the environment field', async () => {
    setConfigForTests({ NODE_ENV: 'test' });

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
      live: '/api/health/live',
      ready: '/api/health/ready',
    });
  });

  it('caches the keeper invoice scan across repeated /health/detail requests', async () => {
    ttlKeeper.clearHealthCache();
    const scanSpy = vi.spyOn(memoryStorage, 'getAllInvoices');

    const app: Express = express();
    app.use(healthDetailRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    const [r1, r2, r3] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/health/detail`),
      fetch(`http://127.0.0.1:${port}/health/detail`),
      fetch(`http://127.0.0.1:${port}/health/detail`),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(scanSpy).toHaveBeenCalledTimes(1);
    scanSpy.mockRestore();
  });
});
