import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { Pool } from 'pg';
import { JobRunner, type RunCompleteEvent } from '../src/jobs/job-runner';
import { PostgresLeadership, advisoryLockId, type Leadership } from '../src/jobs/leadership';

// The runner logs through utils/log, which writes straight to stdout/stderr.
// Silence it so test output stays readable.
beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Deterministic runner: no jitter (random() = 0.5 → zero offset). */
function makeRunner(leadership?: Leadership) {
  return new JobRunner({ leadership, random: () => 0.5 });
}

describe('JobRunner', () => {
  it('never overlaps iterations of the same job', async () => {
    vi.useFakeTimers();
    const runner = makeRunner();
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    runner.register({
      name: 'slow',
      intervalMs: 1_000,
      timeoutMs: 10_000,
      run: async () => {
        active += 1;
        runs += 1;
        maxActive = Math.max(maxActive, active);
        // Each pass takes 3x the interval: setInterval would stack them.
        await new Promise((r) => setTimeout(r, 3_000));
        active -= 1;
      },
    });
    runner.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(maxActive).toBe(1);
    // 1s first delay, then 3s run + 1s gap per pass → 5 passes in 20s.
    expect(runs).toBe(5);
    await runner.stop(10_000);
  });

  it('times out a hung iteration, aborts its signal and releases the slot', async () => {
    vi.useFakeTimers();
    const runner = makeRunner();
    const signals: AbortSignal[] = [];
    runner.register({
      name: 'hung',
      intervalMs: 1_000,
      timeoutMs: 500,
      maxBackoffMs: 1_000,
      run: (signal) => {
        signals.push(signal);
        return new Promise(() => {}); // never settles, ignores the signal
      },
    });
    runner.start();
    await vi.advanceTimersByTimeAsync(1_500); // start at 1000, timeout at 1500
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    const [status] = runner.getStatus();
    expect(status.running).toBe(false);
    expect(status.consecutiveFailures).toBe(1);
    expect(status.lastError).toMatch(/timed out after 500ms/);

    // The next iteration still runs despite the first promise never settling.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(signals).toHaveLength(2);

    // ...and stop() is not blocked by it beyond the run timeout.
    const stopped = runner.stop(10_000);
    await vi.advanceTimersByTimeAsync(500);
    await expect(stopped).resolves.toBe(true);
  });

  it('backs off exponentially after consecutive failures, capped, and resets on success', async () => {
    vi.useFakeTimers();
    const runner = makeRunner();
    const starts: number[] = [];
    let failuresLeft = 5;
    runner.register({
      name: 'flaky',
      intervalMs: 1_000,
      timeoutMs: 100,
      maxBackoffMs: 8_000,
      run: () => {
        starts.push(Date.now());
        if (failuresLeft-- > 0) throw new Error('boom');
      },
    });
    const t0 = Date.now();
    runner.start();
    await vi.advanceTimersByTimeAsync(40_000);
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    expect(starts[0] - t0).toBe(1_000);
    // after failure 1..5: 2s, 4s, 8s, 8s (cap), 8s; then success → 1s, 1s...
    expect(gaps.slice(0, 7)).toEqual([2_000, 4_000, 8_000, 8_000, 8_000, 1_000, 1_000]);
    expect(runner.getStatus()[0].consecutiveFailures).toBe(0);
    await runner.stop(1_000);
  });

  it('applies jitter within ±jitterRatio of the interval', async () => {
    vi.useFakeTimers();
    const runner = new JobRunner({ random: () => 0 }); // lowest jitter
    const starts: number[] = [];
    runner.register({ name: 'j', intervalMs: 1_000, jitterRatio: 0.2, run: () => void starts.push(Date.now()) });
    const t0 = Date.now();
    runner.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(starts[0] - t0).toBe(800);
    expect(starts[1] - starts[0]).toBe(800);
    await runner.stop(100);
  });

  it('reports status, run-complete events and stalled jobs', async () => {
    vi.useFakeTimers();
    const runner = makeRunner();
    const events: RunCompleteEvent[] = [];
    runner.onRunComplete.push((e) => events.push(e));
    runner.onRunComplete.push(() => {
      throw new Error('bad listener must not break the loop');
    });
    let fail = false;
    runner.register({
      name: 'status',
      intervalMs: 1_000,
      timeoutMs: 100,
      maxBackoffMs: 1_000,
      run: () => {
        if (fail) throw new Error('nope');
      },
    });

    expect(runner.getStatus()[0]).toMatchObject({ name: 'status', runCount: 0, leader: null, stalled: false });
    runner.start();
    await vi.advanceTimersByTimeAsync(1_000);
    let status = runner.getStatus()[0];
    expect(status).toMatchObject({ runCount: 1, leader: true, consecutiveFailures: 0, lastError: null, stalled: false });
    expect(status.lastStartedAt).not.toBeNull();
    expect(status.lastSucceededAt).not.toBeNull();
    expect(status.nextRunAt).not.toBeNull();
    expect(events).toEqual([{ job: 'status', durationMs: 0, ok: true }]);

    fail = true;
    await vi.advanceTimersByTimeAsync(3_500);
    status = runner.getStatus()[0];
    expect(status.consecutiveFailures).toBeGreaterThan(0);
    expect(status.lastError).toBe('nope');
    expect(status.stalled).toBe(true); // > 3 × 1s since the last success
    expect(events.at(-1)).toMatchObject({ job: 'status', ok: false });
    expect(events.at(-1)!.error).toBeInstanceOf(Error);
    await runner.stop(100);
  });

  it('does not run a job when this instance is not the leader', async () => {
    vi.useFakeTimers();
    const leadership: Leadership = {
      ensureLeader: vi.fn(async () => false),
      release: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const runner = makeRunner(leadership);
    const run = vi.fn();
    runner.register({ name: 'follower', intervalMs: 1_000, run });
    runner.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).not.toHaveBeenCalled();
    expect(leadership.ensureLeader).toHaveBeenCalled();
    expect(runner.getStatus()[0]).toMatchObject({ leader: false, stalled: false });

    await runner.stop(100);
    expect(leadership.release).toHaveBeenCalledWith('follower');
    expect(leadership.close).toHaveBeenCalled();
  });

  it('stop() waits for the current iteration, and reports false past its deadline', async () => {
    vi.useFakeTimers();
    const runner = makeRunner();
    let finished = false;
    let signal: AbortSignal | undefined;
    runner.register({
      name: 'drain',
      intervalMs: 1_000,
      timeoutMs: 60_000,
      run: async (s) => {
        signal = s;
        await new Promise((r) => setTimeout(r, 5_000));
        finished = true;
      },
    });
    runner.start();
    await vi.advanceTimersByTimeAsync(1_000); // iteration in flight

    const clean = runner.stop(10_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(clean).resolves.toBe(true);
    expect(finished).toBe(true);

    const runner2 = makeRunner();
    runner2.register({
      name: 'too-slow',
      intervalMs: 1_000,
      timeoutMs: 60_000,
      run: async (s) => {
        signal = s;
        await new Promise((r) => setTimeout(r, 30_000));
      },
    });
    runner2.start();
    await vi.advanceTimersByTimeAsync(1_000);
    const dirty = runner2.stop(2_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(dirty).resolves.toBe(false);
    expect(signal!.aborted).toBe(true);
  });

  it('rejects duplicate names and non-positive intervals', () => {
    const runner = makeRunner();
    runner.register({ name: 'a', intervalMs: 1, run: () => {} });
    expect(() => runner.register({ name: 'a', intervalMs: 1, run: () => {} })).toThrow(/already registered/);
    expect(() => runner.register({ name: 'b', intervalMs: 0, run: () => {} })).toThrow(/positive/);
  });
});

describe('advisoryLockId', () => {
  it('is a stable signed 64-bit id per job name', () => {
    const id = advisoryLockId('invoice-expiry-sweep');
    expect(advisoryLockId('invoice-expiry-sweep')).toBe(id);
    expect(advisoryLockId('mvp-payment-monitor')).not.toBe(id);
    const n = BigInt(id);
    expect(n >= -(2n ** 63n) && n < 2n ** 63n).toBe(true);
  });
});

// Postgres-gated: only runs with a real database. Two runners with separate
// pools stand in for two API instances.
const PG_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

describe.skipIf(!PG_URL)('PostgresLeadership (requires TEST_DATABASE_URL/DATABASE_URL)', () => {
  it('lets exactly one of two runners lead a job and hands over on stop', async () => {
    const poolA = new Pool({ connectionString: PG_URL, max: 2 });
    const poolB = new Pool({ connectionString: PG_URL, max: 2 });
    const job = `test-leader-${process.pid}-${Date.now()}`;
    const runsA: number[] = [];
    const runsB: number[] = [];
    const runnerA = makeRunner(new PostgresLeadership(poolA));
    const runnerB = makeRunner(new PostgresLeadership(poolB));
    runnerA.register({ name: job, intervalMs: 50, initialDelayMs: 0, run: () => void runsA.push(Date.now()) });
    runnerB.register({ name: job, intervalMs: 50, initialDelayMs: 20, run: () => void runsB.push(Date.now()) });
    try {
      runnerA.start();
      runnerB.start();
      await new Promise((r) => setTimeout(r, 500));
      expect(runsA.length).toBeGreaterThan(0);
      expect(runsB).toHaveLength(0);
      expect(runnerB.getStatus()[0].leader).toBe(false);

      await runnerA.stop(1_000); // unlocks → leadership moves
      const handoverFrom = Date.now();
      await new Promise((r) => setTimeout(r, 500));
      expect(runsB.some((t) => t >= handoverFrom)).toBe(true);
      expect(runnerB.getStatus()[0].leader).toBe(true);
    } finally {
      await runnerA.stop(1_000);
      await runnerB.stop(1_000);
      await poolA.end();
      await poolB.end();
    }
  });

  it('detects a silently dropped lock connection and re-elects exactly one leader', async () => {
    const poolA = new Pool({ connectionString: PG_URL, max: 2 });
    const poolB = new Pool({ connectionString: PG_URL, max: 2 });
    const admin = new Pool({ connectionString: PG_URL, max: 1 });
    // pg emits 'error' on the pool for the killed idle client; that is expected here.
    poolA.on('error', () => {});
    const job = `test-failover-${process.pid}-${Date.now()}`;
    const runnerA = makeRunner(new PostgresLeadership(poolA));
    const runnerB = makeRunner(new PostgresLeadership(poolB));
    runnerA.register({ name: job, intervalMs: 50, initialDelayMs: 0, run: () => {} });
    runnerB.register({ name: job, intervalMs: 50, initialDelayMs: 20, run: () => {} });
    try {
      runnerA.start();
      runnerB.start();
      await new Promise((r) => setTimeout(r, 300));
      expect(runnerA.getStatus()[0].leader).toBe(true);

      // Kill the session holding the advisory lock, as a network drop would.
      const objid = BigInt.asUintN(32, BigInt(advisoryLockId(job)));
      const killed = await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND objid = $1::oid`,
        [objid.toString()],
      );
      expect(killed.rowCount).toBe(1);
      await new Promise((r) => setTimeout(r, 600));
      const leaders = [runnerA, runnerB].filter((r) => r.getStatus()[0].leader === true);
      expect(leaders).toHaveLength(1);
    } finally {
      await runnerA.stop(1_000);
      await runnerB.stop(1_000);
      await Promise.all([poolA.end(), poolB.end(), admin.end()]);
    }
  });
});
