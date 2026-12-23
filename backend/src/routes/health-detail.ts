import { Router, Request, Response } from 'express';
import { formatUptime } from '../utils/format-uptime';

const router = Router();

// Track server start time for uptime calculation
const startTime: Date = new Date();

/**
 * GET /health/detail
 *
 * Returns detailed health information about the Quittance API server:
 * version, network environment, uptime, and available services.
 *
 * This endpoint is purely informational and does not perform database
 * health checks (out of scope — see issue #80).
 */
export function healthDetailHandler(_req: Request, res: Response): void {
  const now: Date = new Date();
  const uptimeSeconds: number = Math.floor((now.getTime() - startTime.getTime()) / 1000);

  const network: string = process.env.STELLAR_NETWORK || 'TESTNET';
  const nodeEnv: string = process.env.NODE_ENV || 'development';

  res.json({
    status: 'ok',
    service: 'Quittance API',
    version: '1.0.0',
    network,
    environment: nodeEnv,
    uptime: {
      seconds: uptimeSeconds,
      human: formatUptime(uptimeSeconds),
    },
    timestamp: now.toISOString(),
    endpoints: {
      health: '/api/health',
      detail: '/api/health/detail',
    },
  });
}

// Kept for callers and tests that mount the router directly.
router.get('/health/detail', healthDetailHandler);

export default router;
