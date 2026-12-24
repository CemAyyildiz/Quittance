/**
 * Small in-process job runner for the API's background work (issue #1279).
 *
 * Why not setInterval: an interval fires regardless of whether the previous
 * iteration finished, so a slow Horizon poll piles up overlapping passes, and a
 * rejected promise is simply forgotten. Here every job is scheduled with a
 * one-shot timer that is only re-armed once the current iteration has settled
 * (or timed out), which gives the non-overlap guarantee by construction.
 *
 * Each job also:
 * - gets a run timeout; a hung iteration is aborted through its AbortSignal,
 *   recorded as failed and its slot released, so it can block neither the next
 *   iteration nor shutdown forever;
 * - is jittered (±jitterRatio of the delay) so several instances do not hit
 *   Horizon or the database in lockstep;
 * - backs off exponentially after consecutive failures (capped);
 * - is gated by a Leadership implementation so that, with Postgres, exactly
 *   one API instance runs it (see ./leadership.ts).
 *
 * Metrics are deliberately not implemented here: `onRunComplete` listeners are
 * the hook a metrics module can attach to without editing this file.
 */
import logger, { errorFields } from '../utils/log';
import { MemoryLeadership, type Leadership } from './leadership';

export interface JobDefinition {
  /** Unique, stable name. Also the advisory-lock key source under Postgres. */
  name: string;
  /** Nominal delay between the end of one iteration and the start of the next. */
  intervalMs: number;
  /** Max duration of one iteration before it is aborted and counted as failed. */
  timeoutMs?: number;
  /** Delay before the first iteration. Defaults to one (jittered) interval. */
  initialDelayMs?: number;
  /** Fraction of the delay used as ± random jitter. Default 0.1. */
  jitterRatio?: number;
  /** Upper bound for the failure backoff delay. Default 10 × intervalMs. */
  maxBackoffMs?: number;
  /**
   * The work. Must honour `signal` where it can (e.g. pass it to fetch); the
   * runner stops waiting at the timeout either way.
   */
  run(signal: AbortSignal): Promise<unknown> | unknown;
}

export interface RunCompleteEvent {
  job: string;
  durationMs: number;
  ok: boolean;
  error?: unknown;
}

export type RunCompleteListener = (event: RunCompleteEvent) => void;

export interface JobStatus {
  name: string;
  intervalMs: number;
  timeoutMs: number;
  /** null until leadership has been checked at least once. */
  leader: boolean | null;
  running: boolean;
  runCount: number;
  consecutiveFailures: number;
  lastStartedAt: string | null;
  lastSucceededAt: string | null;
  lastFinishedAt: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  nextRunAt: string | null;
  /**
   * True when this instance leads the job but it has not succeeded within
   * stallFactor × intervalMs (measured from the runner start if it never has).
   */
  stalled: boolean;
}

export interface JobRunnerOptions {
  leadership?: Leadership;
  /** Injectable for deterministic tests. Must return [0, 1). */
  random?: () => number;
  /** A job is reported stalled after this many intervals without success. */
  stallFactor?: number;
}

interface JobState {
  def: Required<Omit<JobDefinition, 'initialDelayMs'>> & { initialDelayMs?: number };
  timer: ReturnType<typeof setTimeout> | null;
  /** Settles when the current iteration is over from the runner's view. */
  current: Promise<void> | null;
  controller: AbortController | null;
  leader: boolean | null;
  runCount: number;
  consecutiveFailures: number;
  lastStartedAt: number | null;
  lastSucceededAt: number | null;
  lastFinishedAt: number | null;
  lastDurationMs: number | null;
  lastError: string | null;
  nextRunAt: number | null;
}

/** Thrown into the iteration's result when it exceeds its timeout. */
export class JobTimeoutError extends Error {
  constructor(job: string, timeoutMs: number) {
    super(`Job "${job}" timed out after ${timeoutMs}ms`);
    this.name = 'JobTimeoutError';
  }
}

export class JobRunner {
  /** Listeners called after every iteration (success, failure or timeout). */
  readonly onRunComplete: RunCompleteListener[] = [];

  private readonly jobs = new Map<string, JobState>();
  private readonly leadership: Leadership;
  private readonly random: () => number;
  private readonly stallFactor: number;
  private started = false;
  private stopping = false;
  private startedAt: number | null = null;

  constructor(options: JobRunnerOptions = {}) {
    this.leadership = options.leadership ?? new MemoryLeadership();
    this.random = options.random ?? Math.random;
    this.stallFactor = options.stallFactor ?? 3;
  }

  register(def: JobDefinition): this {
    if (this.jobs.has(def.name)) {
      throw new Error(`Job "${def.name}" is already registered`);
    }
    if (!(def.intervalMs > 0)) {
      throw new Error(`Job "${def.name}" needs a positive intervalMs`);
    }
    this.jobs.set(def.name, {
      def: {
        name: def.name,
        intervalMs: def.intervalMs,
        // Default timeout: one interval, but never under 1s, so a pass cannot
        // silently run longer than the gap it is supposed to leave.
        timeoutMs: def.timeoutMs ?? Math.max(def.intervalMs, 1_000),
        initialDelayMs: def.initialDelayMs,
        jitterRatio: def.jitterRatio ?? 0.1,
        maxBackoffMs: def.maxBackoffMs ?? def.intervalMs * 10,
        run: def.run,
      },
      timer: null,
      current: null,
      controller: null,
      leader: null,
      runCount: 0,
      consecutiveFailures: 0,
      lastStartedAt: null,
      lastSucceededAt: null,
      lastFinishedAt: null,
      lastDurationMs: null,
      lastError: null,
      nextRunAt: null,
    });
    if (this.started && !this.stopping) {
      const state = this.jobs.get(def.name)!;
      this.schedule(state, this.firstDelay(state));
    }
    return this;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.startedAt = Date.now();
    for (const state of this.jobs.values()) {
      this.schedule(state, this.firstDelay(state));
    }
    logger.info('Job runner started', { jobs: [...this.jobs.keys()] });
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  /**
   * Stops scheduling, waits up to `deadlineMs` for in-flight iterations, then
   * aborts whatever is still running and releases leadership.
   *
   * Resolves `true` when every iteration finished inside the deadline.
   */
  async stop(deadlineMs = 25_000): Promise<boolean> {
    if (this.stopping) return true;
    this.stopping = true;

    for (const state of this.jobs.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      state.nextRunAt = null;
    }

    const inFlight = [...this.jobs.values()]
      .map((s) => s.current)
      .filter((p): p is Promise<void> => p !== null);

    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const finished = await Promise.race([
      Promise.allSettled(inFlight).then(() => true),
      new Promise<boolean>((resolve) => {
        deadlineTimer = setTimeout(() => resolve(false), deadlineMs);
        deadlineTimer.unref?.();
      }),
    ]);
    if (deadlineTimer) clearTimeout(deadlineTimer);

    if (!finished) {
      for (const state of this.jobs.values()) state.controller?.abort();
      logger.warn('Job runner stop deadline exceeded; aborted running jobs', { deadlineMs });
    }

    // Unlock explicitly so leadership moves to another instance immediately
    // instead of waiting for the server to notice our connection is gone.
    try {
      for (const name of this.jobs.keys()) await this.leadership.release(name);
      await this.leadership.close();
    } catch (error) {
      logger.warn('Releasing job leadership failed', errorFields(error));
    }

    logger.info('Job runner stopped', { clean: finished });
    return finished;
  }

  getStatus(now: number = Date.now()): JobStatus[] {
    return [...this.jobs.values()].map((s) => {
      const since = s.lastSucceededAt ?? this.startedAt;
      const stalled =
        this.started &&
        !this.stopping &&
        s.leader === true &&
        since !== null &&
        now - since > this.stallFactor * s.def.intervalMs;
      const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
      return {
        name: s.def.name,
        intervalMs: s.def.intervalMs,
        timeoutMs: s.def.timeoutMs,
        leader: s.leader,
        running: s.current !== null,
        runCount: s.runCount,
        consecutiveFailures: s.consecutiveFailures,
        lastStartedAt: iso(s.lastStartedAt),
        lastSucceededAt: iso(s.lastSucceededAt),
        lastFinishedAt: iso(s.lastFinishedAt),
        lastDurationMs: s.lastDurationMs,
        lastError: s.lastError,
        nextRunAt: iso(s.nextRunAt),
        stalled,
      };
    });
  }

  private firstDelay(state: JobState): number {
    return state.def.initialDelayMs ?? this.jitter(state, state.def.intervalMs);
  }

  private jitter(state: JobState, delay: number): number {
    const spread = delay * state.def.jitterRatio;
    return Math.max(0, Math.round(delay + spread * (this.random() * 2 - 1)));
  }

  /** Delay after an iteration: the interval, or exponential backoff on failure. */
  private nextDelay(state: JobState): number {
    const { intervalMs, maxBackoffMs } = state.def;
    if (state.consecutiveFailures === 0) return this.jitter(state, intervalMs);
    const backoff = Math.min(intervalMs * 2 ** state.consecutiveFailures, maxBackoffMs);
    return this.jitter(state, Math.max(backoff, intervalMs));
  }

  private schedule(state: JobState, delayMs: number): void {
    if (this.stopping) return;
    state.nextRunAt = Date.now() + delayMs;
    state.timer = setTimeout(() => {
      state.timer = null;
      state.nextRunAt = null;
      state.current = this.tick(state).finally(() => {
        state.current = null;
      });
    }, delayMs);
    // Background work must never keep the process alive on its own; shutdown
    // is driven explicitly by stop().
    state.timer.unref?.();
  }

  private async tick(state: JobState): Promise<void> {
    let delay = state.def.intervalMs;
    try {
      let leader = false;
      try {
        leader = await this.leadership.ensureLeader(state.def.name);
      } catch (error) {
        logger.warn('Job leadership check failed', { job: state.def.name, ...errorFields(error) });
      }
      if (leader !== state.leader) {
        logger.info(leader ? 'Job leadership acquired' : 'Job not led by this instance', {
          job: state.def.name,
        });
      }
      state.leader = leader;
      if (!leader || this.stopping) {
        delay = this.jitter(state, state.def.intervalMs);
        return;
      }
      await this.runOnce(state);
      delay = this.nextDelay(state);
    } finally {
      this.schedule(state, delay);
    }
  }

  private async runOnce(state: JobState): Promise<void> {
    const { name, timeoutMs } = state.def;
    const controller = new AbortController();
    state.controller = controller;
    const startedAt = Date.now();
    state.lastStartedAt = startedAt;
    state.runCount += 1;

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let ok = false;
    let failure: unknown;
    try {
      await Promise.race([
        // Promise.resolve().then() turns a synchronous throw into a rejection.
        Promise.resolve().then(() => state.def.run(controller.signal)),
        new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            // Abort first so a cooperative job stops its I/O; the race below
            // gives up waiting regardless, releasing the slot.
            controller.abort();
            reject(new JobTimeoutError(name, timeoutMs));
          }, timeoutMs);
          timeoutTimer.unref?.();
        }),
      ]);
      ok = true;
    } catch (error) {
      failure = error;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      state.controller = null;
    }

    const finishedAt = Date.now();
    state.lastFinishedAt = finishedAt;
    state.lastDurationMs = finishedAt - startedAt;
    if (ok) {
      state.lastSucceededAt = finishedAt;
      state.consecutiveFailures = 0;
    } else {
      state.consecutiveFailures += 1;
      state.lastError = errorFields(failure).error;
      logger.error('Job iteration failed', {
        job: name,
        consecutiveFailures: state.consecutiveFailures,
        durationMs: state.lastDurationMs,
        ...errorFields(failure),
      });
    }

    const event: RunCompleteEvent = { job: name, durationMs: state.lastDurationMs, ok };
    if (!ok) event.error = failure;
    for (const listener of this.onRunComplete) {
      try {
        listener(event);
      } catch (error) {
        // A broken metrics listener must not break the job loop.
        logger.warn('onRunComplete listener threw', { job: name, ...errorFields(error) });
      }
    }
  }
}
