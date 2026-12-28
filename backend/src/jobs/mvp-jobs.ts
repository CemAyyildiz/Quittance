/**
 * Job definitions for the MVP server's background work (issue #1279).
 *
 * These replace the bare setInterval timers that server-mvp.ts used to start
 * (startExpirySweep / startMvpPaymentMonitor, kept exported for existing
 * callers and tests). Unlike runExpirySweep, the expiry job lets errors
 * propagate so the runner records the failure, backs off and reports it in
 * /api/health/detail instead of silently returning 0.
 */
import type { JobDefinition } from './job-runner';
import { EXPIRY_LEDGER_SAFETY_MARGIN_MS, EXPIRY_SWEEP_INTERVAL_MS, type ExpirySweeper } from '../utils/invoice-expiry';
import {
  MVP_PAYMENT_POLL_INTERVAL_MS,
  runMvpPaymentMonitorPass,
  type MvpPaymentFeed,
  type MvpPaymentStore,
} from '../services/mvp-payment-monitor';
import {
  SESSION_SWEEP_BATCH,
  SESSION_SWEEP_INTERVAL_MS,
  type SessionStore,
} from '../storage/session-store';
import type { TtlKeeper } from '../services/ttl-keeper.service';
import {
  ESCROW_POLL_INTERVAL_MS,
  EscrowIndexingService,
} from '../services/escrow-indexing.service';
import {
  CONTRACT_EVENT_INDEXER_INTERVAL_MS,
  CONTRACT_EVENT_INDEXER_JOB,
  type ContractEventIndexer,
} from '../services/contract-event-indexer';

export const EXPIRY_SWEEP_JOB = 'invoice-expiry-sweep';
export const PAYMENT_MONITOR_JOB = 'mvp-payment-monitor';
export const SESSION_SWEEP_JOB = 'seller-session-sweep';
export const TTL_KEEPER_JOB = 'anchor-ttl-keeper';
export const ESCROW_INDEXER_JOB = 'escrow-event-indexer';
export { CONTRACT_EVENT_INDEXER_JOB };

export function createContractEventIndexerJob(
  indexer: Pick<ContractEventIndexer, 'enabled' | 'runOnce'>,
  intervalMs: number = CONTRACT_EVENT_INDEXER_INTERVAL_MS,
): JobDefinition | null {
  // Disabled when no anchor contract id is configured.
  if (!indexer.enabled) return null;
  return {
    name: CONTRACT_EVENT_INDEXER_JOB,
    intervalMs,
    timeoutMs: Math.max(intervalMs * 2, 30_000),
    initialDelayMs: 0,
    run: (signal) => indexer.runOnce(signal),
  };
}

export function createExpirySweepJob(
  sweeper: ExpirySweeper,
  intervalMs: number = EXPIRY_SWEEP_INTERVAL_MS,
  checkHorizon?: () => Promise<{ reachable: boolean; stale?: boolean; latestLedgerClosedAt?: string }>,
): JobDefinition {
  return {
    name: EXPIRY_SWEEP_JOB,
    intervalMs,
    timeoutMs: Math.min(intervalMs, 30_000),
    run: async () => {
      if (!checkHorizon) {
        await sweeper.markExpiredInvoices();
        return;
      }
      const horizon = await checkHorizon();
      const closedAt = horizon.latestLedgerClosedAt ? Date.parse(horizon.latestLedgerClosedAt) : NaN;
      if (!horizon.reachable || horizon.stale || !Number.isFinite(closedAt)) return;
      await sweeper.markExpiredInvoices(new Date(closedAt - EXPIRY_LEDGER_SAFETY_MARGIN_MS));
    },
  };
}

export function createPaymentMonitorJob(
  store: MvpPaymentStore,
  feed: MvpPaymentFeed,
  intervalMs: number = MVP_PAYMENT_POLL_INTERVAL_MS,
): JobDefinition {
  return {
    name: PAYMENT_MONITOR_JOB,
    intervalMs,
    // A pass polls Horizon once per seller; give it a few intervals before we
    // call it hung, since the next pass cannot start until this one settles.
    timeoutMs: Math.max(intervalMs * 4, 20_000),
    // The old monitor ran a pass immediately at startup; keep that.
    initialDelayMs: 0,
    run: () => runMvpPaymentMonitorPass(store, feed),
  };
}

/** Polls Soroban RPC for escrow contract events and settles invoices. */
export function createEscrowIndexerJob(
  service: EscrowIndexingService,
  contractId: string,
  intervalMs: number = ESCROW_POLL_INTERVAL_MS,
): JobDefinition {
  return {
    name: ESCROW_INDEXER_JOB,
    intervalMs,
    timeoutMs: Math.max(intervalMs * 4, 20_000),
    initialDelayMs: 0,
    run: () => service.pollOnce(contractId),
  };
}

/** Drops expired challenge nonces and sessions, a bounded batch per pass. */
export function createSessionSweepJob(
  getStore: () => Promise<SessionStore>,
  intervalMs: number = SESSION_SWEEP_INTERVAL_MS,
): JobDefinition {
  return {
    name: SESSION_SWEEP_JOB,
    intervalMs,
    timeoutMs: Math.min(intervalMs, 30_000),
    run: async () => {
      await (await getStore()).prune(Date.now(), SESSION_SWEEP_BATCH);
    },
  };
}

/** Keeps on-chain receipt anchor entries alive and restores archived ones (#1238). */
export function createTtlKeeperJob(
  keeper: Pick<TtlKeeper, 'runPass'>,
  intervalMs: number = 60 * 60_000,
): JobDefinition {
  return {
    name: TTL_KEEPER_JOB,
    intervalMs,
    timeoutMs: Math.min(intervalMs, 5 * 60_000),
    run: async (signal) => {
      await keeper.runPass(signal);
    },
  };
}
