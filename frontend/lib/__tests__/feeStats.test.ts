import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeFeeBumpPerOpFee,
  computeFeeBumpTotalFeeStroops,
  computeTotalFeeStroops,
  DEFAULT_FEE_CACHE_TTL_MS,
  DEFAULT_MAX_FEE_STROOPS,
  deriveFeeBids,
  FALLBACK_FEE_BIDS,
  getFeeStats,
  invalidateFeeStatsCache,
  nextFeeTier,
  stroopsToXlm,
  type HorizonFeeStatsResponse,
} from '../feeStats';

describe('feeStats (#1240)', () => {
  beforeEach(() => {
    invalidateFeeStatsCache();
    vi.restoreAllMocks();
  });

  it('derives low, typical and high bids from Horizon percentiles', () => {
    const raw: HorizonFeeStatsResponse = {
      last_ledger: '500000',
      last_ledger_base_fee: '100',
      fee_charged: {
        min: '100',
        p10: '150',
        p50: '400',
        mode: '300',
        p90: '1200',
        max: '5000',
      },
    };

    expect(deriveFeeBids(raw, DEFAULT_MAX_FEE_STROOPS)).toEqual({
      low: 150,
      typical: 400,
      high: 1200,
    });
  });

  it('clamps every bid to the configured maximum even when mode spikes far above it', () => {
    const raw: HorizonFeeStatsResponse = {
      last_ledger_base_fee: '100',
      fee_charged: {
        p10: '500',
        p50: '1000',
        mode: '9999999', // far above cap
        p90: '5000000',
      },
    };

    const bids = deriveFeeBids(raw, 25_000);
    expect(bids).toEqual({
      low: 500,
      typical: 25_000,
      high: 25_000,
    });
  });

  it('caches statistics briefly and refreshes once TTL elapses (e.g. after a surge ends)', async () => {
    let clock = 1_000_000;
    const fetcher = vi
      .fn<[], Promise<HorizonFeeStatsResponse>>()
      .mockResolvedValueOnce({
        last_ledger: '100',
        last_ledger_base_fee: '100',
        fee_charged: { p10: '1000', p50: '5000', mode: '5000', p90: '20000' },
      })
      .mockResolvedValueOnce({
        last_ledger: '105',
        last_ledger_base_fee: '100',
        fee_charged: { p10: '100', p50: '100', mode: '100', p90: '200' },
      });

    const surge = await getFeeStats({ fetcher, now: () => clock });
    expect(surge.isFallback).toBe(false);
    expect(surge.bids).toEqual({ low: 1000, typical: 5000, high: 20000 });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Within cache TTL -> returns cached surge bids without hitting Horizon again
    clock += DEFAULT_FEE_CACHE_TTL_MS - 1_000;
    const cached = await getFeeStats({ fetcher, now: () => clock });
    expect(cached.bids).toEqual({ low: 1000, typical: 5000, high: 20000 });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // After cache TTL expires -> picks up lower post-surge fees
    clock += 2_000;
    const calm = await getFeeStats({ fetcher, now: () => clock });
    expect(calm.bids).toEqual({ low: 100, typical: 100, high: 200 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('supports forceRefresh to bypass cache immediately', async () => {
    const fetcher = vi
      .fn<[], Promise<HorizonFeeStatsResponse>>()
      .mockResolvedValueOnce({
        last_ledger_base_fee: '100',
        fee_charged: { p10: '100', p50: '200', p90: '400' },
      })
      .mockResolvedValueOnce({
        last_ledger_base_fee: '100',
        fee_charged: { p10: '300', p50: '600', p90: '1200' },
      });

    await getFeeStats({ fetcher });
    const refreshed = await getFeeStats({ fetcher, forceRefresh: true });
    expect(refreshed.bids).toEqual({ low: 300, typical: 600, high: 1200 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('falls back to documented defaults with isFallback=true when Horizon is unavailable', async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error('Horizon 503'));
    const result = await getFeeStats({ fetcher });

    expect(result.isFallback).toBe(true);
    expect(result.bids).toEqual(FALLBACK_FEE_BIDS);
  });

  it('computes regular, fee-bump, XLM formatting, and next-tier helpers accurately', () => {
    expect(computeTotalFeeStroops(500, 1)).toBe(500);
    expect(computeTotalFeeStroops(500, 2)).toBe(1000);

    // Inner 2-op tx paid 1000 total (500/op). Target 300 -> must stay >= 500 (inner rate).
    expect(computeFeeBumpPerOpFee(1000, 2, 300)).toBe(500);
    // Speed-up with minIncrementStroops=100 raises above inner rate
    expect(computeFeeBumpPerOpFee(1000, 2, 300, { minIncrementStroops: 100 })).toBe(600);
    // Fee-bump total fee covers inner ops + 1 outer wrapper op
    expect(computeFeeBumpTotalFeeStroops(600, 2)).toBe(1800);

    expect(stroopsToXlm(100)).toBe('0.00001');
    expect(stroopsToXlm(500)).toBe('0.00005');
    expect(stroopsToXlm(10_000_000)).toBe('1');

    expect(nextFeeTier('low')).toBe('typical');
    expect(nextFeeTier('typical')).toBe('high');
    expect(nextFeeTier('high')).toBeNull();
  });
});
