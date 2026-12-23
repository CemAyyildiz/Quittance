import { Router, Request, Response } from 'express';
import { formatUptime } from '../utils/format-uptime';
import stellarService from '../services/stellar.service';
import { VERSION } from '../generated/build-info';
import healthProbesRouter from './health';
import { runtime } from '../lifecycle/runtime';
import { checkStorage } from '../lifecycle/storage-check';
import { registerMountedRoute } from './define-route';
import { getHealthDetail } from './definitions/system';

const router = Router();

// Liveness/readiness live in ./health.ts; mounted through this router so the
// existing `app.use('/api', healthDetailRouter)` in server-mvp.ts serves them
// without another registration line there.
router.use(healthProbesRouter);

// Track server start time for uptime calculation
const startTime: Date = new Date();

/**
 * GET /health/detail
 *
 * Returns detailed health information about the Quittance API server and
 * probes Horizon with a short timeout. On Horizon failure returns 503 while
 * keeping the process up. Does not include secrets.
 *
 * Also reports storage reachability/latency and per-job status from the job
 * runner (issue #1279). A stalled job (no success within 3x its interval) is
 * flagged in `jobs[].stalled` and `jobsStalled`, but does not change the HTTP
 * status: Horizon/config failures keep their existing 503 semantics.
 */
// Mounted at /api in server-mvp.ts; the definition carries the full path.
registerMountedRoute(router, '/api', getHealthDetail, async (_req: Request, res: Response) => {
  const now: Date = new Date();
  const uptimeSeconds: number = Math.floor((now.getTime() - startTime.getTime()) / 1000);

  const configuredNetwork = process.env.STELLAR_NETWORK?.trim() || 'TESTNET';
  const normalizedNetwork = configuredNetwork.toUpperCase();
  const networkIsValid = normalizedNetwork === 'TESTNET' || normalizedNetwork === 'PUBLIC';
  const horizonUrlConfigured =
    Boolean(process.env.STELLAR_HORIZON_URL?.trim()) || networkIsValid;
  const nodeEnv: string = process.env.NODE_ENV || 'development';

  const base = {
    service: 'Quittance API',
    version: VERSION,
    network: networkIsValid ? normalizedNetwork : 'INVALID',
    networkStatus: networkIsValid ? 'configured' : 'invalid',
    horizonStatus: horizonUrlConfigured ? 'configured' : 'not configured',
    environment: nodeEnv,
    uptime: {
      seconds: uptimeSeconds,
      human: formatUptime(uptimeSeconds),
    },
    timestamp: now.toISOString(),
    endpoints: {
      health: '/api/health',
      detail: '/api/health/detail',
      live: '/api/health/live',
      ready: '/api/health/ready',
    },
    ...(await jobAndStorageFields()),
  };

  if (!networkIsValid || !horizonUrlConfigured) {
    res.status(503).json({
      status: 'error',
      message: !networkIsValid
        ? 'Invalid Stellar network configuration'
        : 'Horizon URL not configured',
      ...base,
    });
    return;
  }

  const horizon = await stellarService.checkHorizonHealth();

  if (!horizon.reachable) {
    res.status(503).json({
      status: 'error',
      message: 'Horizon unreachable',
      ...base,
    });
    return;
  }

  // Any successful probe satisfies the readiness "Horizon reachable" gate.
  runtime.horizonProbed = true;

  res.json({
    status: 'ok',
    ...base,
    latestLedger: horizon.latestLedger,
  });
});

/**
 * Per-job status and storage latency; empty jobs when no runner started.
 * This route is public, so raw database and job error text stays in the logs
 * and is never part of the response.
 */
async function jobAndStorageFields() {
  const { error: _storageError, ...storage } = await checkStorage();
  const jobs = (runtime.runner?.getStatus() ?? []).map((job) => ({
    ...job,
    lastError: job.lastError ? 'Last run failed; see the server logs' : null,
  }));
  return {
    shuttingDown: runtime.shuttingDown,
    storage,
    jobs,
    jobsStalled: jobs.some((job) => job.stalled),
  };
}

export default router;
