import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../config/stellar', () => ({
  server: {},
  NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  getSellerKeypair: vi.fn(),
  STELLAR_HORIZON_URL: 'https://horizon-testnet.example',
}));

import stellarService from '../stellar.service';

describe('StellarService.checkHorizonHealth', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns latest ledger when Horizon root answers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          history_latest_ledger: 987654,
          core_latest_ledger: 987660,
          history_latest_ledger_closed_at: new Date().toISOString(),
        }),
      })
    );

    const result = await stellarService.checkHorizonHealth(500, true);

    expect(result).toMatchObject({
      reachable: true,
      latestLedger: 987654,
      coreLatestLedger: 987660,
      historyLatestLedger: 987654,
      ledgerGap: 6,
      stale: false,
    });
    expect(fetch).toHaveBeenCalledWith(
      'https://horizon-testnet.example/',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('returns unreachable when Horizon is slow past the timeout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            return;
          }
          if (signal.aborted) {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
            return;
          }
          signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        });
      })
    );

    const result = await stellarService.checkHorizonHealth(40, true);

    expect(result).toEqual({ reachable: false });
  });

  it('returns unreachable on non-OK Horizon response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        json: async () => ({}),
      })
    );

    const result = await stellarService.checkHorizonHealth(500, true);

    expect(result).toEqual({ reachable: false });
  });

  it('marks a closed ledger older than the configured threshold as stale', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        history_latest_ledger: 100,
        core_latest_ledger: 120,
        history_latest_ledger_closed_at: new Date(Date.now() - 120_000).toISOString(),
      }),
    }));
    const result = await stellarService.checkHorizonHealth(500, true);
    expect(result).toMatchObject({ reachable: true, latestLedger: 100, ledgerGap: 20, stale: true });
    expect(result.latestLedgerAgeSeconds).toBeGreaterThanOrEqual(120);
  });

  it('shares one in-flight request and caches the freshness snapshot', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ history_latest_ledger: 987654, history_latest_ledger_closed_at: new Date().toISOString() }),
    });
    vi.stubGlobal('fetch', fetchMock);
    await Promise.all([stellarService.checkHorizonHealth(500, true), stellarService.checkHorizonHealth(500, true)]);
    await stellarService.checkHorizonHealth();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
