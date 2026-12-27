/**
 * Live Horizon fee statistics pricing with caching, clamping, and fallback (issue #1240).
 *
 * Reads Horizon's `/fee_stats` endpoint, caches the derived bids briefly so
 * repeated builds do not hammer Horizon (while keeping the TTL short enough to
 * react quickly when a fee surge ends), and derives three per-operation bids
 * (`low`, `typical`, `high`) clamped to a configurable maximum.
 *
 * If fee statistics are unavailable, falls back to documented static defaults
 * and marks `isFallback: true` so the UI can inform the payer.
 */

export type FeeTier = 'low' | 'typical' | 'high';

export interface FeeBids {
  /** Per-operation bid in stroops (derived from p10 / floor). */
  low: number;
  /** Per-operation bid in stroops (derived from p50 / mode). */
  typical: number;
  /** Per-operation bid in stroops (derived from p90). */
  high: number;
}

export interface HorizonFeeDistribution {
  min?: string | number;
  mode?: string | number;
  max?: string | number;
  p10?: string | number;
  p20?: string | number;
  p30?: string | number;
  p40?: string | number;
  p50?: string | number;
  p60?: string | number;
  p70?: string | number;
  p80?: string | number;
  p90?: string | number;
  p95?: string | number;
  p99?: string | number;
}

export interface HorizonFeeStatsResponse {
  last_ledger?: string;
  last_ledger_base_fee?: string | number;
  ledger_capacity_usage?: string;
  fee_charged?: HorizonFeeDistribution;
  max_fee?: HorizonFeeDistribution;
}

export interface FeeStatsResult {
  bids: FeeBids;
  /** True when Horizon fee stats could not be fetched and fallback bids were used. */
  isFallback: boolean;
  fetchedAt: number;
  lastLedger?: string;
  maxFeeStroops: number;
}

export interface GetFeeStatsOptions {
  /** Custom Horizon `/fee_stats` fetcher (injected by tests or callers). */
  fetcher?: () => Promise<HorizonFeeStatsResponse>;
  /** Horizon base URL used when `fetcher` is omitted. */
  horizonUrl?: string;
  /** Upper clamp per operation in stroops. Defaults to `DEFAULT_MAX_FEE_STROOPS`. */
  maxFeeStroops?: number;
  /** Cache TTL in ms. Defaults to `DEFAULT_FEE_CACHE_TTL_MS` (15 seconds). */
  cacheTtlMs?: number;
  /** Bypass the cache and fetch fresh statistics. */
  forceRefresh?: boolean;
  /** Clock function for deterministic tests. */
  now?: () => number;
}

/** Stellar protocol minimum per-operation base fee (100 stroops = 0.00001 XLM). */
export const MIN_BASE_FEE_STROOPS = 100;

/** Default configurable cap per operation (100,000 stroops = 0.01 XLM). */
export const DEFAULT_MAX_FEE_STROOPS = 100_000;

/** Short cache lifetime (15 s) so fees stay current when a surge starts or ends. */
export const DEFAULT_FEE_CACHE_TTL_MS = 15_000;

/**
 * Documented fallback per-operation bids (in stroops) used when Horizon
 * `/fee_stats` is unavailable or returns unusable data:
 * - low:     100 stroops (0.00001 XLM, protocol base fee)
 * - typical: 500 stroops (0.00005 XLM, modest buffer above base fee)
 * - high:   2000 stroops (0.00020 XLM, surge buffer)
 */
export const FALLBACK_FEE_BIDS: Readonly<FeeBids> = Object.freeze({
  low: 100,
  typical: 500,
  high: 2_000,
});

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.ceil(value) : undefined;
  }
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : undefined;
  }
  return undefined;
}

function resolveConfiguredMaxFee(): number {
  const raw =
    typeof process !== 'undefined' ? process.env?.NEXT_PUBLIC_MAX_FEE_STROOPS : undefined;
  return parsePositiveInt(raw) ?? DEFAULT_MAX_FEE_STROOPS;
}

/**
 * Derive monotonic, clamped `{ low, typical, high }` per-operation bids (in
 * stroops) from a Horizon `/fee_stats` payload.
 */
export function deriveFeeBids(
  raw: HorizonFeeStatsResponse,
  maxFeeStroops: number = resolveConfiguredMaxFee(),
): FeeBids {
  const baseFloor = Math.max(
    MIN_BASE_FEE_STROOPS,
    parsePositiveInt(raw.last_ledger_base_fee) ?? MIN_BASE_FEE_STROOPS,
  );
  const cap = Math.max(baseFloor, parsePositiveInt(maxFeeStroops) ?? DEFAULT_MAX_FEE_STROOPS);
  const clamp = (value: number): number => Math.min(Math.max(baseFloor, Math.ceil(value)), cap);

  const charged = raw.fee_charged;
  const maxFee = raw.max_fee;

  const p10 = parsePositiveInt(charged?.p10) ?? parsePositiveInt(charged?.min) ?? baseFloor;
  const p50 = parsePositiveInt(charged?.p50);
  const mode = parsePositiveInt(charged?.mode);
  const p90 =
    parsePositiveInt(charged?.p90) ??
    parsePositiveInt(maxFee?.p90) ??
    parsePositiveInt(charged?.p95);

  const low = clamp(p10);
  const typicalCandidate = Math.max(p50 ?? baseFloor, mode ?? baseFloor, low);
  const typical = clamp(typicalCandidate);
  const highCandidate = Math.max(p90 ?? typical, typical);
  const high = clamp(highCandidate);

  return { low, typical, high };
}

function clampedFallbackBids(maxFeeStroops: number): FeeBids {
  const cap = Math.max(MIN_BASE_FEE_STROOPS, parsePositiveInt(maxFeeStroops) ?? DEFAULT_MAX_FEE_STROOPS);
  const clamp = (value: number) => Math.min(Math.max(MIN_BASE_FEE_STROOPS, value), cap);
  return {
    low: clamp(FALLBACK_FEE_BIDS.low),
    typical: clamp(FALLBACK_FEE_BIDS.typical),
    high: clamp(FALLBACK_FEE_BIDS.high),
  };
}

interface CacheEntry {
  horizonKey: string;
  maxFeeStroops: number;
  result: FeeStatsResult;
}

let cachedEntry: CacheEntry | null = null;

/** Clear the in-memory fee statistics cache (for tests or after a surge ends). */
export function invalidateFeeStatsCache(): void {
  cachedEntry = null;
}

async function fetchHorizonFeeStats(horizonUrl: string): Promise<HorizonFeeStatsResponse> {
  const url = new URL('/fee_stats', horizonUrl);
  const response = await fetch(url.toString(), { cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`Horizon fee_stats failed with status ${response.status}`);
  }
  return (await response.json()) as HorizonFeeStatsResponse;
}

/**
 * Fetch (or return cached) Horizon fee statistics and derive low / typical / high bids.
 * Falls back to `FALLBACK_FEE_BIDS` with `isFallback: true` if Horizon is unavailable.
 */
export async function getFeeStats(options: GetFeeStatsOptions = {}): Promise<FeeStatsResult> {
  const now = options.now ?? Date.now;
  const maxFeeStroops = Math.max(
    MIN_BASE_FEE_STROOPS,
    parsePositiveInt(options.maxFeeStroops) ?? resolveConfiguredMaxFee(),
  );
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_FEE_CACHE_TTL_MS;
  const horizonUrl = options.horizonUrl ?? 'https://horizon-testnet.stellar.org';
  const horizonKey = options.fetcher ? '__custom__' : horizonUrl;

  if (
    !options.forceRefresh &&
    cachedEntry &&
    cachedEntry.horizonKey === horizonKey &&
    cachedEntry.maxFeeStroops === maxFeeStroops &&
    now() - cachedEntry.result.fetchedAt < cacheTtlMs
  ) {
    return cachedEntry.result;
  }

  try {
    const raw = options.fetcher
      ? await options.fetcher()
      : await fetchHorizonFeeStats(horizonUrl);
    if (!raw || typeof raw !== 'object' || (!raw.fee_charged && !raw.max_fee && !raw.last_ledger_base_fee)) {
      throw new Error('Malformed fee_stats response');
    }
    const result: FeeStatsResult = {
      bids: deriveFeeBids(raw, maxFeeStroops),
      isFallback: false,
      fetchedAt: now(),
      lastLedger: raw.last_ledger,
      maxFeeStroops,
    };
    cachedEntry = { horizonKey, maxFeeStroops, result };
    return result;
  } catch {
    return {
      bids: clampedFallbackBids(maxFeeStroops),
      isFallback: true,
      fetchedAt: now(),
      maxFeeStroops,
    };
  }
}

/** Total fee in stroops for a regular transaction (`perOp * operationCount`). */
export function computeTotalFeeStroops(perOpStroops: number, operationCount: number): number {
  const ops = Math.max(1, Math.trunc(operationCount));
  const rate = Math.max(MIN_BASE_FEE_STROOPS, Math.ceil(perOpStroops));
  return rate * ops;
}

/**
 * Compute a valid per-operation max fee for a Stellar fee-bump transaction (CAP-15).
 *
 * CAP-15 requires `bumpFeePerOp >= innerTotalFee / innerOperationCount`.
 * When `minIncrementStroops > 0` (e.g. speeding up a stuck transaction), the
 * returned rate is guaranteed to be strictly above the inner rate.
 */
export function computeFeeBumpPerOpFee(
  innerTotalFeeStroops: number,
  innerOperationCount: number,
  targetPerOpStroops?: number,
  options: { minIncrementStroops?: number; maxFeeStroops?: number } = {},
): number {
  const ops = Math.max(1, Math.trunc(innerOperationCount));
  const innerRate = Math.ceil(Math.max(MIN_BASE_FEE_STROOPS * ops, innerTotalFeeStroops) / ops);
  const minValid = innerRate + Math.max(0, Math.trunc(options.minIncrementStroops ?? 0));
  const target = targetPerOpStroops !== undefined ? Math.ceil(targetPerOpStroops) : minValid;
  const desired = Math.max(MIN_BASE_FEE_STROOPS, minValid, target);
  if (options.maxFeeStroops !== undefined) {
    // Never clamp below the protocol-required minimum for this inner transaction.
    return Math.min(desired, Math.max(minValid, Math.ceil(options.maxFeeStroops)));
  }
  return desired;
}

/** Total max fee in stroops for a fee-bump wrapping `innerOperationCount` operations. */
export function computeFeeBumpTotalFeeStroops(
  perOpStroops: number,
  innerOperationCount: number,
): number {
  const ops = Math.max(1, Math.trunc(innerOperationCount));
  return Math.max(MIN_BASE_FEE_STROOPS, Math.ceil(perOpStroops)) * (ops + 1);
}

/** Next higher bid tier, or `null` when already at `high`. */
export function nextFeeTier(tier: FeeTier): FeeTier | null {
  if (tier === 'low') return 'typical';
  if (tier === 'typical') return 'high';
  return null;
}

/** Format an integer stroop amount as a clean XLM decimal string. */
export function stroopsToXlm(stroops: number): string {
  const whole = Math.floor(stroops / 10_000_000);
  const frac = Math.abs(Math.trunc(stroops) % 10_000_000)
    .toString()
    .padStart(7, '0')
    .replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}
