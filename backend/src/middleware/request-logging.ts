// Per-request structured logging and HTTP metrics.
//
// One log line per request, written when the response is done rather than
// when it starts, so the line can carry status, duration and size:
//
// - 'finish' means the last byte was handed to the OS -> normal completion;
// - 'close' without a prior 'finish' means the client went away first, so the
//   line is marked `aborted: true` (and counted separately in metrics).
//
// Because nothing is measured when headers are written, a long-lived response
// such as Server-Sent Events is measured over its whole lifetime.
//
// The rest of the request runs inside a log scope carrying the request id, so
// any logger call made by handlers or services (even after awaits) includes it.

import type { NextFunction, Request, Response } from 'express';
import logger, { runWithLogContext } from '../utils/log';
import { metrics, recordVerifyOutcome, secondsSince, statusClass } from '../utils/metrics';

export const UNMATCHED_ROUTE = 'unmatched';

const KNOWN_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/**
 * The route *pattern* (e.g. `/api/invoices/:id`), never the raw path, so log
 * aggregation and metric labels stay bounded. Anything that did not match a
 * route (404s, requests answered by global middleware) shares one label.
 */
export function routeLabel(req: Request): string {
  const path = (req.route as { path?: unknown } | undefined)?.path;
  if (typeof path !== 'string') return UNMATCHED_ROUTE;
  return `${req.baseUrl ?? ''}${path}` || '/';
}

/**
 * The authenticated account, when an auth layer has set one. The MVP API has
 * no authentication middleware yet (seller keys arrive in the query/body), so
 * this reads the conventional `res.locals.account` hook and is empty today.
 */
const authenticatedAccount = (res: Response): string | undefined => {
  const account = (res.locals as { account?: unknown }).account;
  return typeof account === 'string' && account ? account : undefined;
};

const chunkLength = (chunk: unknown, encoding?: unknown): number => {
  if (chunk == null || typeof chunk === 'function') return 0;
  if (typeof chunk === 'string') return Buffer.byteLength(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8');
  if (chunk instanceof Uint8Array) return chunk.byteLength;
  return 0;
};

export function requestLogging(req: Request, res: Response, next: NextFunction): void {
  const start = process.hrtime.bigint();
  const method = KNOWN_METHODS.has(req.method) ? req.method : 'OTHER';
  let bytes = 0;
  // The route is snapshotted while the handler is running (on res.json/end):
  // by the time 'finish' fires, a mounted router may have restored baseUrl.
  let route: string | undefined;
  const currentRoute = (): string => route ?? routeLabel(req);
  const snapshotRoute = () => {
    if (route === undefined || route === UNMATCHED_ROUTE) route = routeLabel(req);
  };

  // Count body bytes as they are written; covers send(), streams and SSE.
  const originalWrite = res.write;
  const originalEnd = res.end;
  res.write = function (this: Response, chunk: unknown, ...rest: unknown[]) {
    bytes += chunkLength(chunk, rest[0]);
    snapshotRoute();
    return (originalWrite as (...a: unknown[]) => boolean).call(this, chunk, ...rest);
  } as Response['write'];
  res.end = function (this: Response, chunk?: unknown, ...rest: unknown[]) {
    bytes += chunkLength(chunk, rest[0]);
    snapshotRoute();
    return (originalEnd as (...a: unknown[]) => Response).call(this, chunk, ...rest);
  } as Response['end'];

  // Verify outcomes are read from the JSON body (see recordVerifyOutcome).
  const originalJson = res.json;
  res.json = function (this: Response, body?: unknown) {
    snapshotRoute();
    recordVerifyOutcome(currentRoute(), body);
    return originalJson.call(this, body);
  } as Response['json'];

  metrics.httpInFlight.inc();
  let logged = false;
  const complete = (aborted: boolean) => {
    if (logged) return;
    logged = true;
    metrics.httpInFlight.dec();

    const durationSeconds = secondsSince(start);
    const routeName = currentRoute();
    const status = res.statusCode;
    if (aborted) {
      metrics.httpAborted.inc({ method, route: routeName });
    } else {
      const labels = { method, route: routeName, status_class: statusClass(status) };
      metrics.httpRequests.inc(labels);
      metrics.httpDuration.observe(labels, durationSeconds);
    }

    const account = authenticatedAccount(res);
    const entry = {
      requestId: req.requestId,
      method: req.method,
      route: routeName,
      status,
      durationMs: Math.round(durationSeconds * 1e6) / 1e3,
      responseBytes: bytes,
      ...(account ? { account } : {}),
      ...(aborted ? { aborted: true } : {}),
    };
    if (status >= 500) logger.error('request completed', entry);
    else if (status >= 400 || aborted) logger.warn('request completed', entry);
    else logger.info('request completed', entry);
  };
  res.on('finish', () => complete(false));
  res.on('close', () => complete(!res.writableFinished));

  runWithLogContext({ requestId: req.requestId }, () => next(), currentRoute);
}
