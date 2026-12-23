/**
 * Liveness and readiness probes (issue #1279).
 *
 * - GET /health/live: the process is up and the event loop answers. Never
 *   checks dependencies, so a Horizon or DB outage does not get us killed
 *   and restarted in a loop.
 * - GET /health/ready: 200 only when this instance should receive traffic:
 *   started and listening, storage reachable and migrated, Stellar network
 *   config valid, at least one Horizon probe succeeded, and not shutting
 *   down. Load balancers / systemd checks use this one.
 *
 * GET /health (the original always-ok check) is untouched in server-mvp.ts.
 */
import { Router, Request, Response } from 'express';
import { getNetworkConfig, runtime } from '../lifecycle/runtime';
import { checkStorage } from '../lifecycle/storage-check';

const router = Router();

router.get('/health/live', (_req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

router.get('/health/ready', async (_req: Request, res: Response) => {
  const network = getNetworkConfig();
  // Skip the DB round trip once we know we are going away.
  const storage = runtime.shuttingDown ? null : await checkStorage();

  const checks = {
    started: runtime.listening,
    shuttingDown: runtime.shuttingDown,
    storage: storage
      ? { mode: storage.mode, reachable: storage.reachable, migrated: storage.migrated, latencyMs: storage.latencyMs }
      : null,
    network: { name: network.network, valid: network.valid && network.horizonUrlConfigured },
    horizonProbed: runtime.horizonProbed,
  };

  const ready =
    runtime.listening &&
    !runtime.shuttingDown &&
    storage !== null &&
    storage.reachable &&
    storage.migrated &&
    checks.network.valid &&
    runtime.horizonProbed;

  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : runtime.shuttingDown ? 'shutting_down' : 'not_ready',
    timestamp: new Date().toISOString(),
    checks,
  });
});

export default router;
