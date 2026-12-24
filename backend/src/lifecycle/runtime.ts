/**
 * Process-wide runtime state shared by the entrypoint and the health routes
 * (issue #1279).
 *
 * Kept in its own tiny module (no imports of the app or the database pool at
 * load time) so routes can read readiness without creating import cycles, and
 * so importing the app in tests leaves everything in its initial, not-started
 * state: no runner, nothing ready.
 */
import type { JobRunner } from '../jobs/job-runner';

export interface RuntimeState {
  /** Set by startServer(); null when the app was imported without starting. */
  runner: JobRunner | null;
  /** True once startServer() has the HTTP server listening. */
  listening: boolean;
  /** At least one Horizon probe succeeded since start. */
  horizonProbed: boolean;
  /** Set as the very first step of shutdown so readiness flips to 503 at once. */
  shuttingDown: boolean;
}

export const runtime: RuntimeState = {
  runner: null,
  listening: false,
  horizonProbed: false,
  shuttingDown: false,
};

/** Test helper: back to the pristine imported state. */
export function resetRuntime(): void {
  runtime.runner = null;
  runtime.listening = false;
  runtime.horizonProbed = false;
  runtime.shuttingDown = false;
}

export interface NetworkConfig {
  network: string;
  valid: boolean;
  horizonUrlConfigured: boolean;
}

/** Same rules /api/health/detail has always applied (read live from env). */
export function getNetworkConfig(): NetworkConfig {
  const normalized = (process.env.STELLAR_NETWORK?.trim() || 'TESTNET').toUpperCase();
  const valid = normalized === 'TESTNET' || normalized === 'PUBLIC';
  return {
    network: valid ? normalized : 'INVALID',
    valid,
    // An explicit URL, or a valid network whose default Horizon URL we know.
    horizonUrlConfigured: Boolean(process.env.STELLAR_HORIZON_URL?.trim()) || valid,
  };
}

type ShutdownRequester = (reason: string, exitCode: number) => void;
let shutdownRequester: ShutdownRequester | null = null;

/** Registered by startServer(); lets low-level modules ask for an orderly exit. */
export function setShutdownRequester(fn: ShutdownRequester | null): void {
  shutdownRequester = fn;
}

/**
 * Ask for an orderly shutdown (e.g. from the DB pool's error handler).
 * Returns false when no server was started (imported app / tests), in which
 * case the caller should just log.
 */
export function requestShutdown(reason: string, exitCode = 1): boolean {
  if (!shutdownRequester) return false;
  shutdownRequester(reason, exitCode);
  return true;
}
