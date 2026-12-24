/**
 * Entrypoint lifecycle for the API (issue #1279): listen, start the job
 * runner, track readiness, and shut down gracefully.
 *
 * Nothing here runs at import time. server-mvp.ts calls startServer() only
 * from its entrypoint block, so tests that `import app` start no jobs and bind
 * no port.
 *
 * Shutdown order (SIGTERM/SIGINT, fatal error or DB pool failure):
 *   1. mark not ready (readiness → 503) and stop accepting connections;
 *   2. let in-flight requests and the current job iterations finish, bounded
 *      by one drain deadline (QUITTANCE_SHUTDOWN_DEADLINE_MS, default 25s);
 *   3. run shutdown hooks (stream closers, e.g. SSE) and close the DB pool;
 *   4. exit 0 when everything drained in time, 1 otherwise (or on fatal).
 */
import type { Application } from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import logger, { errorFields } from '../utils/log';
import { JobRunner, type JobDefinition } from '../jobs/job-runner';
import { metrics } from '../utils/metrics';
import { MemoryLeadership, PostgresLeadership, type Leadership } from '../jobs/leadership';
import { getNetworkConfig, runtime, setShutdownRequester } from './runtime';
import { pool } from '../config/database';
import stellarService from '../services/stellar.service';

export const DEFAULT_SHUTDOWN_DEADLINE_MS = 25_000;
const HORIZON_RETRY_MS = 5_000;

export function shutdownDeadlineFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.QUITTANCE_SHUTDOWN_DEADLINE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SHUTDOWN_DEADLINE_MS;
}

export type ShutdownHook = () => Promise<void> | void;

export interface StartServerOptions {
  port: number | string;
  jobs?: JobDefinition[];
  /** Defaults to Postgres advisory locks when DATABASE_URL is set, else memory. */
  leadership?: Leadership;
  drainDeadlineMs?: number;
  /** Probe used for the "first Horizon probe succeeded" readiness gate. */
  probeHorizon?: () => Promise<boolean>;
  /** SIGTERM/SIGINT + unhandledRejection/uncaughtException. Default true. */
  installProcessHandlers?: boolean;
  /** Called with the exit code at the end of shutdown. Default process.exit. */
  exit?: (code: number) => void;
  /** Closers run before the HTTP server drains (e.g. SSE streams, which never end on their own). */
  preDrainHooks?: ShutdownHook[];
  /** Extra closers run during shutdown, after the drain. */
  shutdownHooks?: ShutdownHook[];
  /** Called once listening (used for the startup banner). */
  onListening?: (port: number) => void;
}

export interface RunningServer {
  server: Server | null;
  runner: JobRunner;
  /** Resolves with the exit code once shutdown has completed. */
  shutdown(reason: string, exitCode?: number): Promise<number>;
  /** Resolves once the HTTP server is listening (rejects on listen error). */
  listening: Promise<number>;
}

async function defaultProbeHorizon(): Promise<boolean> {
  const result = await stellarService.checkHorizonHealth();
  return result.reachable;
}

async function defaultLeadership(): Promise<Leadership> {
  if (!process.env.DATABASE_URL) return new MemoryLeadership();
  return new PostgresLeadership(pool);
}

async function closeDatabasePool(): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  await pool.end();
}

/**
 * Starts the HTTP server and background jobs. Synchronous up to listen() so a
 * signal arriving during startup always finds a shutdown handler installed.
 */
export function startServer(app: Application, options: StartServerOptions): RunningServer {
  const deadlineMs = options.drainDeadlineMs ?? shutdownDeadlineFromEnv();
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const hooks = options.shutdownHooks ?? [];
  const preDrainHooks = options.preDrainHooks ?? [];
  const installHandlers = options.installProcessHandlers ?? true;

  // Runner is created up front (leadership resolved lazily below) so the
  // health routes can report registered jobs from the first request on.
  const leadershipReady: Promise<Leadership> = options.leadership
    ? Promise.resolve(options.leadership)
    : defaultLeadership();
  // Mark handled: a failure surfaces (and is logged) on the first ensureLeader.
  leadershipReady.catch(() => undefined);
  const lazyLeadership: Leadership = {
    ensureLeader: async (job) => (await leadershipReady).ensureLeader(job),
    release: async (job) => (await leadershipReady).release(job),
    close: async () => (await leadershipReady).close(),
  };
  const runner = new JobRunner({ leadership: lazyLeadership });
  // Export per-job iteration counts and durations to /metrics (#1278). The
  // runner itself stays metrics-agnostic; this listener is the only coupling.
  runner.onRunComplete.push(({ job, durationMs, ok }) => {
    metrics.jobRuns.inc({ job, outcome: ok ? 'ok' : 'error' });
    metrics.jobDuration.observe({ job }, durationMs / 1000);
  });
  for (const job of options.jobs ?? []) runner.register(job);
  runtime.runner = runner;
  runtime.shuttingDown = false;
  runtime.listening = false;
  runtime.horizonProbed = false;

  let server: Server | null = null;
  let horizonTimer: ReturnType<typeof setTimeout> | null = null;
  let shutdownPromise: Promise<number> | null = null;
  const processListeners: Array<[string, (...args: any[]) => void]> = [];

  const shutdown = (reason: string, exitCode = 0): Promise<number> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      runtime.shuttingDown = true;
      logger.info('Shutdown started', { reason, deadlineMs });
      if (horizonTimer) clearTimeout(horizonTimer);

      const started = Date.now();
      const remaining = () => Math.max(0, deadlineMs - (Date.now() - started));

      for (const hook of preDrainHooks) {
        try {
          await hook();
        } catch (error) {
          logger.warn('Shutdown hook failed', errorFields(error));
        }
      }

      // Stop accepting connections; close() resolves once in-flight requests
      // are done. Idle keep-alive sockets would otherwise hold it open until
      // their keep-alive timeout, so they are closed repeatedly while we drain
      // (and responses get `Connection: close`, see the request hook below).
      const httpClosed = server
        ? new Promise<void>((resolve) => server!.close(() => resolve()))
        : Promise.resolve();
      server?.closeIdleConnections?.();
      const idleSweeper = setInterval(() => server?.closeIdleConnections?.(), 100);
      idleSweeper.unref?.();

      const jobsStopped = runner.stop(deadlineMs);

      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const drained = await Promise.race([
        Promise.all([httpClosed, jobsStopped]).then(([, jobsClean]) => jobsClean),
        new Promise<boolean>((resolve) => {
          deadlineTimer = setTimeout(() => resolve(false), deadlineMs);
          deadlineTimer.unref?.();
        }),
      ]);
      clearTimeout(deadlineTimer);
      clearInterval(idleSweeper);
      if (!drained) {
        logger.warn('Drain deadline exceeded; closing remaining connections', { deadlineMs });
        server?.closeAllConnections?.();
      }

      for (const hook of hooks) {
        try {
          await hook();
        } catch (error) {
          logger.warn('Shutdown hook failed', errorFields(error));
        }
      }
      try {
        await Promise.race([
          closeDatabasePool(),
          new Promise((resolve) => setTimeout(resolve, Math.max(remaining(), 1_000)).unref?.()),
        ]);
      } catch (error) {
        logger.warn('Closing database pool failed', errorFields(error));
      }

      for (const [event, listener] of processListeners) process.off(event, listener);
      setShutdownRequester(null);

      const code = exitCode !== 0 ? exitCode : drained ? 0 : 1;
      logger.info('Shutdown complete', { reason, exitCode: code, drained });
      exit(code);
      return code;
    })();
    return shutdownPromise;
  };

  setShutdownRequester((reason, code) => {
    void shutdown(reason, code);
  });

  if (installHandlers) {
    const on = (event: string, listener: (...args: any[]) => void) => {
      process.on(event, listener);
      processListeners.push([event, listener]);
    };
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      on(signal, () => {
        if (shutdownPromise) {
          // Deliberately NOT a force-exit: under `npm run`/tsx with systemd's
          // default KillMode=control-group the node process receives SIGTERM
          // both from systemd and relayed by its wrapper, and a "second signal
          // kills" rule would skip the drain. The drain deadline bounds us.
          logger.warn('Signal received while already shutting down; ignoring', { signal });
          return;
        }
        void shutdown(signal, 0);
      });
    }
    on('unhandledRejection', (reason: unknown) => {
      logger.error('Unhandled promise rejection; shutting down', {
        ...errorFields(reason),
        stack: reason instanceof Error ? reason.stack : undefined,
      });
      void shutdown('unhandledRejection', 1);
    });
    on('uncaughtException', (error: Error) => {
      logger.error('Uncaught exception; shutting down', {
        ...errorFields(error),
        stack: error.stack,
      });
      void shutdown('uncaughtException', 1);
    });
  }

  const network = getNetworkConfig();
  if (!network.valid || !network.horizonUrlConfigured) {
    // Keep serving (liveness, /api/health) but never report ready: a
    // misconfigured network would make every payment check wrong.
    logger.error('Invalid Stellar network configuration; instance will not become ready', {
      network: network.network,
    });
  }

  const probe = options.probeHorizon ?? defaultProbeHorizon;
  const probeLoop = async () => {
    if (runtime.shuttingDown) return;
    let ok = false;
    try {
      ok = await probe();
    } catch (error) {
      logger.warn('Horizon readiness probe failed', errorFields(error));
    }
    if (ok) {
      runtime.horizonProbed = true;
      logger.info('Horizon reachable; readiness gate passed');
      return;
    }
    if (!runtime.shuttingDown) {
      horizonTimer = setTimeout(() => void probeLoop(), HORIZON_RETRY_MS);
      horizonTimer.unref?.();
    }
  };

  const listening = new Promise<number>((resolve, reject) => {
    if (runtime.shuttingDown) return reject(new Error('Shutdown requested before listen'));
    server = app.listen(options.port);
    server.once('error', (error) => {
      logger.error('HTTP server error during startup', errorFields(error));
      reject(error);
      void shutdown('listen error', 1);
    });
    // A signal right after listen() closes the server before 'listening'
    // fires (which then never fires): settle the promise instead of hanging.
    server.once('close', () => reject(new Error('Server closed before listening')));
    // During shutdown, ask clients to drop keep-alive connections so the
    // drain is not held open by idle sockets.
    server.on('request', (_req, res) => {
      if (runtime.shuttingDown) res.setHeader('Connection', 'close');
    });
    server.once('listening', () => {
      const port = (server!.address() as AddressInfo).port;
      if (runtime.shuttingDown) {
        // A signal arrived between listen() and now; shutdown() already
        // called close(), nothing more to start.
        resolve(port);
        return;
      }
      runtime.listening = true;
      options.onListening?.(port);
      runner.start();
      void probeLoop();
      resolve(port);
    });
  });
  // Startup failures are handled via shutdown(); avoid a second unhandled
  // rejection when nobody awaits `listening`.
  listening.catch(() => undefined);

  return {
    get server() {
      return server;
    },
    runner,
    shutdown,
    listening,
  };
}
