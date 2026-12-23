import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import healthRouter from '../src/routes/health';
import { startServer, type RunningServer } from '../src/lifecycle/server-lifecycle';
import { resetRuntime, runtime } from '../src/lifecycle/runtime';

/**
 * A minimal app with the real readiness routes plus a deliberately slow
 * endpoint, started through the same startServer() the entrypoint uses.
 */
function buildApp(slowMs: number) {
  const app = express();
  app.use('/api', healthRouter);
  app.get('/slow', async (_req, res) => {
    await new Promise((r) => setTimeout(r, slowMs));
    res.json({ done: true });
  });
  return app;
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 3_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('condition not met in time');
}

let running: RunningServer | null = null;

beforeEach(() => {
  vi.stubEnv('DATABASE_URL', '');
  vi.stubEnv('STELLAR_NETWORK', 'TESTNET');
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  if (running) await running.shutdown('test cleanup');
  running = null;
  resetRuntime();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('graceful shutdown', () => {
  it('becomes ready, then drains an in-flight request and the current job before exiting 0', async () => {
    const exit = vi.fn();
    let jobFinished = false;
    const app = buildApp(400);
    running = startServer(app, {
      port: 0,
      installProcessHandlers: false,
      exit,
      drainDeadlineMs: 5_000,
      probeHorizon: async () => true,
      jobs: [
        {
          name: 'slow-job',
          intervalMs: 60_000,
          initialDelayMs: 0,
          timeoutMs: 10_000,
          run: async () => {
            await new Promise((r) => setTimeout(r, 300));
            jobFinished = true;
          },
        },
      ],
    });
    const port = await running.listening;
    const base = `http://127.0.0.1:${port}`;

    await waitFor(async () => (await fetch(`${base}/api/health/ready`)).status === 200);
    expect((await fetch(`${base}/api/health/live`)).status).toBe(200);
    await waitFor(() => runtime.runner!.getStatus()[0].running);

    const slow = fetch(`${base}/slow`).then(async (r) => ({ status: r.status, body: await r.json() }));
    await new Promise((r) => setTimeout(r, 50)); // request is now in flight

    const done = running.shutdown('SIGTERM');

    // Readiness flips to 503 immediately (checked through the same app; the
    // listening socket no longer accepts new connections).
    const ready = await request(app).get('/api/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.body.status).toBe('shutting_down');
    // Liveness is unaffected by shutdown.
    expect((await request(app).get('/api/health/live')).status).toBe(200);

    await expect(slow).resolves.toEqual({ status: 200, body: { done: true } });
    await expect(done).resolves.toBe(0);
    expect(jobFinished).toBe(true);
    expect(exit).toHaveBeenCalledWith(0);
    await expect(fetch(`${base}/api/health/live`)).rejects.toThrow();
  });

  it('exits 1 when in-flight work exceeds the drain deadline', async () => {
    const exit = vi.fn();
    running = startServer(buildApp(3_000), {
      port: 0,
      installProcessHandlers: false,
      exit,
      drainDeadlineMs: 300,
      probeHorizon: async () => true,
    });
    const port = await running.listening;
    const slow = fetch(`http://127.0.0.1:${port}/slow`).catch((e) => e);
    await new Promise((r) => setTimeout(r, 50));

    const started = Date.now();
    await expect(running.shutdown('SIGTERM')).resolves.toBe(1);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(exit).toHaveBeenCalledWith(1);
    // The connection was force-closed, so the client sees an error.
    expect(await slow).toBeInstanceOf(Error);
  });

  it('stays not ready until the first Horizon probe succeeds', async () => {
    let horizonUp = false;
    running = startServer(buildApp(0), {
      port: 0,
      installProcessHandlers: false,
      exit: vi.fn(),
      probeHorizon: async () => horizonUp,
    });
    const port = await running.listening;
    const res = await fetch(`http://127.0.0.1:${port}/api/health/ready`);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.checks).toMatchObject({ started: true, horizonProbed: false, shuttingDown: false });
    // The retry loop runs every 5s; rather than wait, flip the gate the way a
    // successful probe would.
    horizonUp = true;
    runtime.horizonProbed = horizonUp;
    expect((await fetch(`http://127.0.0.1:${port}/api/health/ready`)).status).toBe(200);
  });

  it('is never ready with an invalid Stellar network', async () => {
    vi.stubEnv('STELLAR_NETWORK', 'NOPE');
    running = startServer(buildApp(0), {
      port: 0,
      installProcessHandlers: false,
      exit: vi.fn(),
      probeHorizon: async () => true,
    });
    const port = await running.listening;
    await waitFor(() => runtime.horizonProbed);
    expect((await fetch(`http://127.0.0.1:${port}/api/health/ready`)).status).toBe(503);
  });

  it('a SIGTERM during startup still exits cleanly and starts no jobs', async () => {
    const exit = vi.fn();
    const run = vi.fn();
    const sigtermListenersBefore = process.listeners('SIGTERM').length;
    running = startServer(buildApp(0), {
      port: 0,
      exit,
      probeHorizon: async () => true,
      jobs: [{ name: 'never', intervalMs: 1_000, initialDelayMs: 0, run }],
    });
    // Before 'listening' has fired.
    process.emit('SIGTERM');
    await running.listening.catch(() => undefined);
    await waitFor(() => exit.mock.calls.length > 0);
    expect(exit).toHaveBeenCalledWith(0);
    expect(run).not.toHaveBeenCalled();
    expect(runtime.listening).toBe(false);
    // Process handlers were removed again.
    expect(process.listeners('SIGTERM').length).toBe(sigtermListenersBefore);
  });

  it('turns an unhandled rejection into an orderly exit 1', async () => {
    const exit = vi.fn();
    running = startServer(buildApp(0), {
      port: 0,
      exit,
      probeHorizon: async () => true,
    });
    await running.listening;
    process.emit('unhandledRejection', new Error('kaboom'), Promise.resolve());
    await waitFor(() => exit.mock.calls.length > 0);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
