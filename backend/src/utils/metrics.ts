// Minimal Prometheus metrics registry (no dependencies).
//
// Supports counters, gauges and histograms with fixed label names, rendered in
// the Prometheus text exposition format (version 0.0.4). It is deliberately
// small: no summaries, no exemplars, no push gateway.
//
// Cardinality: every metric declares its label names up front and caps the
// number of distinct label sets (MAX_SERIES). Once the cap is hit, new label
// sets are folded into one series whose labels are all "overflow", so a bug
// that passes an unbounded value (an invoice id, a raw path) cannot grow memory
// without limit. Callers are still expected to pass only bounded values.
//
// Tests: the module-level `registry` is shared by the instrumented services, so
// tests call `resetMetrics()` (zeroes every series but keeps the definitions).
// `createRegistry()` builds an isolated registry for unit tests of the
// primitives themselves.

import { timingSafeEqual, createHash } from 'crypto';
import type { Request, Response } from 'express';
import { getLogScope } from './log';
import { VerifyErrorCode } from './verify-errors';

export type Labels = Record<string, string>;

const MAX_SERIES = 200;
const OVERFLOW = 'overflow';

const escapeLabelValue = (v: string): string =>
  v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');

const escapeHelp = (v: string): string => v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');

const formatNumber = (n: number): string => {
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return '+Inf';
  if (n === -Infinity) return '-Inf';
  return String(n);
};

abstract class Metric<S> {
  protected series = new Map<string, { labels: Labels; state: S }>();

  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: readonly string[],
  ) {}

  abstract readonly type: 'counter' | 'gauge' | 'histogram';
  protected abstract initial(): S;

  /** Normalise labels to exactly the declared names, then find/create the series. */
  protected get(labels: Labels = {}): S {
    const normalised: Labels = {};
    for (const name of this.labelNames) normalised[name] = String(labels[name] ?? '');
    let key = JSON.stringify(this.labelNames.map((n) => normalised[n]));
    let entry = this.series.get(key);
    if (!entry) {
      if (this.series.size >= MAX_SERIES) {
        for (const name of this.labelNames) normalised[name] = OVERFLOW;
        key = JSON.stringify(this.labelNames.map(() => OVERFLOW));
        entry = this.series.get(key);
      }
      if (!entry) {
        entry = { labels: normalised, state: this.initial() };
        this.series.set(key, entry);
      }
    }
    return entry.state;
  }

  reset(): void {
    this.series.clear();
  }

  protected labelString(labels: Labels, extra?: Labels): string {
    const all = { ...labels, ...extra };
    const parts = Object.entries(all).map(([k, v]) => `${k}="${escapeLabelValue(v)}"`);
    return parts.length ? `{${parts.join(',')}}` : '';
  }

  protected abstract renderSeries(labels: Labels, state: S): string[];

  render(): string {
    const lines = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} ${this.type}`];
    for (const { labels, state } of this.series.values()) lines.push(...this.renderSeries(labels, state));
    return lines.join('\n');
  }
}

export class Counter extends Metric<{ value: number }> {
  readonly type = 'counter' as const;
  protected initial() {
    return { value: 0 };
  }
  inc(labels?: Labels, by = 1): void {
    if (by < 0 || !Number.isFinite(by)) return; // counters only go up
    this.get(labels).value += by;
  }
  /** Current value, for tests. */
  value(labels?: Labels): number {
    return this.get(labels).value;
  }
  protected renderSeries(labels: Labels, s: { value: number }) {
    return [`${this.name}${this.labelString(labels)} ${formatNumber(s.value)}`];
  }
}

export class Gauge extends Metric<{ value: number }> {
  readonly type = 'gauge' as const;
  protected initial() {
    return { value: 0 };
  }
  set(labels: Labels | undefined, value: number): void {
    this.get(labels).value = value;
  }
  inc(labels?: Labels, by = 1): void {
    this.get(labels).value += by;
  }
  dec(labels?: Labels, by = 1): void {
    this.get(labels).value -= by;
  }
  value(labels?: Labels): number {
    return this.get(labels).value;
  }
  protected renderSeries(labels: Labels, s: { value: number }) {
    return [`${this.name}${this.labelString(labels)} ${formatNumber(s.value)}`];
  }
}

interface HistogramState {
  counts: number[];
  sum: number;
  count: number;
}

/** Default buckets in seconds: 5ms .. 30s, suited to HTTP and upstream calls. */
export const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

export class Histogram extends Metric<HistogramState> {
  readonly type = 'histogram' as const;
  readonly buckets: number[];

  constructor(name: string, help: string, labelNames: readonly string[], buckets = DEFAULT_BUCKETS) {
    super(name, help, labelNames);
    this.buckets = [...buckets].sort((a, b) => a - b);
  }
  protected initial(): HistogramState {
    return { counts: this.buckets.map(() => 0), sum: 0, count: 0 };
  }
  observe(labels: Labels | undefined, value: number): void {
    if (!Number.isFinite(value)) return;
    const s = this.get(labels);
    s.sum += value;
    s.count += 1;
    // Stored per bucket (non-cumulative); render() accumulates.
    const i = this.buckets.findIndex((b) => value <= b);
    if (i >= 0) s.counts[i] += 1;
  }
  /** Observation count, for tests. */
  count(labels?: Labels): number {
    return this.get(labels).count;
  }
  protected renderSeries(labels: Labels, s: HistogramState) {
    const lines: string[] = [];
    let cumulative = 0;
    this.buckets.forEach((b, i) => {
      cumulative += s.counts[i];
      lines.push(`${this.name}_bucket${this.labelString(labels, { le: formatNumber(b) })} ${cumulative}`);
    });
    lines.push(`${this.name}_bucket${this.labelString(labels, { le: '+Inf' })} ${s.count}`);
    lines.push(`${this.name}_sum${this.labelString(labels)} ${formatNumber(s.sum)}`);
    lines.push(`${this.name}_count${this.labelString(labels)} ${s.count}`);
    return lines;
  }
}

export class Registry {
  private metrics = new Map<string, Metric<unknown>>();

  private register<M extends Metric<any>>(metric: M): M {
    if (this.metrics.has(metric.name)) throw new Error(`Metric already registered: ${metric.name}`);
    this.metrics.set(metric.name, metric);
    return metric;
  }
  counter(name: string, help: string, labelNames: readonly string[] = []): Counter {
    return this.register(new Counter(name, help, labelNames));
  }
  gauge(name: string, help: string, labelNames: readonly string[] = []): Gauge {
    return this.register(new Gauge(name, help, labelNames));
  }
  histogram(name: string, help: string, labelNames: readonly string[] = [], buckets?: number[]): Histogram {
    return this.register(new Histogram(name, help, labelNames, buckets));
  }
  /** Zero every series; definitions stay registered. */
  reset(): void {
    for (const m of this.metrics.values()) m.reset();
  }
  render(): string {
    return [...this.metrics.values()].map((m) => m.render()).join('\n') + '\n';
  }
}

export const createRegistry = (): Registry => new Registry();

/** Process-wide registry used by the instrumented services and GET /metrics. */
export const registry = createRegistry();

export const resetMetrics = (): void => registry.reset();

// ---------------------------------------------------------------------------
// Application metrics. Label values must be bounded (see the comments on each).
// ---------------------------------------------------------------------------

export const metrics = {
  /** route = Express route pattern or "unmatched"; status_class = 2xx..5xx. */
  httpRequests: registry.counter('quittance_http_requests_total', 'Completed HTTP requests.', [
    'method',
    'route',
    'status_class',
  ]),
  httpDuration: registry.histogram(
    'quittance_http_request_duration_seconds',
    'HTTP request duration from arrival to response finish, in seconds.',
    ['method', 'route', 'status_class'],
  ),
  httpAborted: registry.counter(
    'quittance_http_requests_aborted_total',
    'HTTP requests whose connection closed before the response finished.',
    ['method', 'route'],
  ),
  httpInFlight: registry.gauge('quittance_http_requests_in_flight', 'HTTP requests currently being served.'),
  /** endpoint = verify | partial_payment; code = a VerifyErrorCode, "OK" or "OTHER". */
  verifyOutcomes: registry.counter(
    'quittance_verify_outcomes_total',
    'Payment verification outcomes by result code.',
    ['endpoint', 'code'],
  ),
  /** source = verify | partial_payment | simulate | monitor | other. */
  settlements: registry.counter('quittance_settlements_total', 'Invoices settled (marked PAID) by source.', [
    'source',
  ]),
  /** upstream = horizon | soroban_rpc; operation = service method name; outcome = ok | not_found | error. */
  upstreamDuration: registry.histogram(
    'quittance_upstream_request_duration_seconds',
    'Duration of calls to Stellar Horizon / Soroban RPC, in seconds.',
    ['upstream', 'operation', 'outcome'],
  ),
  upstreamFailures: registry.counter(
    'quittance_upstream_failures_total',
    'Failed calls to Stellar Horizon / Soroban RPC (not-found answers excluded).',
    ['upstream', 'operation'],
  ),
  monitorPassDuration: registry.histogram(
    'quittance_monitor_pass_duration_seconds',
    'Duration of one payment-monitor pass, in seconds.',
    ['monitor'],
  ),
  monitorPassFailures: registry.counter(
    'quittance_monitor_pass_failures_total',
    'Payment-monitor passes that threw.',
    ['monitor'],
  ),
  monitorLastPass: registry.gauge(
    'quittance_monitor_last_pass_timestamp_seconds',
    'Unix time at which the last payment-monitor pass finished.',
    ['monitor'],
  ),
  monitorPending: registry.gauge(
    'quittance_monitor_pending_invoices',
    'Pending invoices seen by the last payment-monitor pass.',
    ['monitor'],
  ),
  monitorLag: registry.histogram(
    'quittance_monitor_settlement_lag_seconds',
    'Time between a payment landing on-chain and the monitor confirming it, in seconds.',
    ['monitor'],
    [1, 5, 10, 30, 60, 120, 300, 600, 1800, 3600],
  ),
  /**
   * Background job iterations from the job runner (#1279), fed by its
   * onRunComplete hook. `job` is a fixed job name, so the label set is bounded.
   * outcome = ok | error.
   */
  jobRuns: registry.counter('quittance_job_runs_total', 'Background job iterations by outcome.', ['job', 'outcome']),
  jobDuration: registry.histogram(
    'quittance_job_run_duration_seconds',
    'Duration of one background job iteration, in seconds.',
    ['job'],
  ),
  /** outcome = delivered | dropped | error | disabled. */
  webhookDeliveries: registry.counter('quittance_webhook_deliveries_total', 'Paid-invoice webhook outcomes.', [
    'outcome',
  ]),
  /** outcome = sent | failed | not_configured. */
  emailDeliveries: registry.counter('quittance_email_deliveries_total', 'Invoice email outcomes.', ['outcome']),
  /** operation = storage interface method name; outcome = ok | error. */
  storeDuration: registry.histogram(
    'quittance_store_operation_duration_seconds',
    'Duration of invoice store operations, in seconds.',
    ['operation', 'outcome'],
    [0.0005, 0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  ),
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export const secondsSince = (startNs: bigint): number => Number(process.hrtime.bigint() - startNs) / 1e9;

export const statusClass = (status: number): string =>
  status >= 100 && status < 600 ? `${Math.floor(status / 100)}xx` : 'unknown';

const isNotFound = (err: unknown): boolean => {
  const e = err as { name?: string; response?: { status?: number }; status?: number } | null;
  return e?.name === 'NotFoundError' || e?.response?.status === 404 || e?.status === 404;
};

export type Upstream = 'horizon' | 'soroban_rpc';

/**
 * Time one upstream call. `operation` must be a fixed string (a method name),
 * never an address or hash. A 404 from Horizon (unknown tx/account) is a normal
 * answer, so it is labelled not_found and not counted as a failure.
 */
export async function observeUpstream<T>(upstream: Upstream, operation: string, fn: () => Promise<T>): Promise<T> {
  const start = process.hrtime.bigint();
  try {
    const result = await fn();
    metrics.upstreamDuration.observe({ upstream, operation, outcome: 'ok' }, secondsSince(start));
    return result;
  } catch (err) {
    const outcome = isNotFound(err) ? 'not_found' : 'error';
    metrics.upstreamDuration.observe({ upstream, operation, outcome }, secondsSince(start));
    if (outcome === 'error') metrics.upstreamFailures.inc({ upstream, operation });
    throw err;
  }
}

/**
 * Wrap a store so every method call is timed. A Proxy is used (rather than
 * editing each implementation) so memory and Postgres stores are covered in
 * one place and synchronous methods stay synchronous. Methods are looked up
 * on every access, so `vi.spyOn(store, ...)` in tests keeps working.
 */
export function instrumentStore<T extends object>(store: T): T {
  const wrappers = new WeakMap<Function, Function>();
  return new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      let wrapped = wrappers.get(value);
      if (!wrapped) {
        const operation = prop;
        wrapped = function (this: unknown, ...args: unknown[]) {
          const start = process.hrtime.bigint();
          const done = (outcome: 'ok' | 'error') =>
            metrics.storeDuration.observe({ operation, outcome }, secondsSince(start));
          let result: unknown;
          try {
            // Call on the real target so private fields / `this` keep working.
            result = value.apply(target, args);
          } catch (err) {
            done('error');
            throw err;
          }
          if (result && typeof (result as Promise<unknown>).then === 'function') {
            return (result as Promise<unknown>).then(
              (v) => {
                done('ok');
                return v;
              },
              (err) => {
                done('error');
                throw err;
              },
            );
          }
          done('ok');
          return result;
        };
        wrappers.set(value, wrapped);
      }
      return wrapped;
    },
  });
}

/** Constant-time comparison of two strings (hashed first so lengths match). */
const safeEqual = (a: string, b: string): boolean =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

/**
 * GET /metrics. Protected by `Authorization: Bearer $METRICS_TOKEN`.
 * With no METRICS_TOKEN configured the endpoint does not exist (404, same body
 * as any unknown route), so metrics are never exposed by accident.
 */
export function metricsHandler(req: Request, res: Response): void {
  const token = process.env.METRICS_TOKEN;
  if (!token) {
    res.status(404).json({ success: false, error: 'Endpoint not found' });
    return;
  }
  const header = req.header('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match || !safeEqual(match[1].trim(), token)) {
    res.set('WWW-Authenticate', 'Bearer').status(401).json({ success: false, error: 'Unauthorized' });
    return;
  }
  res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8').send(registry.render());
}

// ---------------------------------------------------------------------------
// Settlement source and verify outcomes (derived from the request scope)
// ---------------------------------------------------------------------------


/** Route patterns that settle invoices, mapped to a bounded `source` label. */
const SETTLEMENT_SOURCE_BY_ROUTE: Record<string, string> = {
  '/api/invoices/:id/verify': 'verify',
  '/api/invoices/:id/partial-payment': 'partial_payment',
  '/api/invoices/:id/simulate-payment': 'simulate',
};

/**
 * Count one settlement. The source is read from the async scope rather than
 * passed in, so the service method signatures (and the route handlers, which
 * other work streams own) do not change: the payment monitor runs its pass in
 * a `{ job: 'payment-monitor' }` scope, and requests carry their route.
 */
export function recordSettlement(): void {
  const scope = getLogScope();
  let source = 'other';
  if (scope?.fields.job === 'payment-monitor') source = 'monitor';
  else if (scope?.route) source = SETTLEMENT_SOURCE_BY_ROUTE[scope.route()] ?? 'other';
  metrics.settlements.inc({ source });
}

const VERIFY_ENDPOINT_BY_ROUTE: Record<string, string> = {
  '/api/invoices/:id/verify': 'verify',
  '/api/invoices/:id/partial-payment': 'partial_payment',
};

const KNOWN_VERIFY_CODES = new Set<string>(Object.values(VerifyErrorCode));

/**
 * Record a verification outcome from the JSON body a verify route sends. The
 * handlers already put a VerifyErrorCode in `code` on every failure, so
 * reading the response keeps this out of the handler bodies. Unknown codes
 * (e.g. a rate-limit body) are folded into OTHER to keep the label bounded.
 */
export function recordVerifyOutcome(route: string, body: unknown): void {
  const endpoint = VERIFY_ENDPOINT_BY_ROUTE[route];
  if (!endpoint || !body || typeof body !== 'object') return;
  const { success, code } = body as { success?: unknown; code?: unknown };
  let label = 'OTHER';
  if (success === true) label = 'OK';
  else if (typeof code === 'string' && KNOWN_VERIFY_CODES.has(code)) label = code;
  metrics.verifyOutcomes.inc({ endpoint, code: label });
}
