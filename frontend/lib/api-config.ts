import { getPublicConfig } from './config';

/**
 * Mock API selection guard.
 *
 * The mock API is intended for **local development only**.
 * Production and demo environments must use the real backend.
 *
 * Rules (all must pass for mock to be enabled):
 * - `NEXT_PUBLIC_USE_MOCK` must be exactly `"true"`
 * - `NODE_ENV` must not be `"production"` (hard block for deployed builds)
 *
 * Unset / `"false"` / any other value → real API (safe default).
 */
export function isMockEnabled(): boolean {
  // `useMock` is false outside the development profile, whatever the variable says.
  return getPublicConfig().useMock;
}
