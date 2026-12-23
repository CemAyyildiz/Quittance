/**
 * Route definitions shared by the Express app, the OpenAPI generator and the
 * contract test (issue #1280).
 *
 * A definition declares, in zod, everything a client can send (path params,
 * query, body, headers) and every response status the handler can produce.
 * `registerRoute` is the single place that:
 *   1. registers the Express route,
 *   2. validates the request against the declared schemas and formats a
 *      failure through `formatZodError` into the shared error envelope,
 *   3. normalises every error body into
 *      `{ success: false, code, error, ...optional fields, requestId }`,
 *   4. under NODE_ENV=test, checks every JSON body the handler sends against
 *      the schema declared for that status and records violations for
 *      tests/openapi-contract.test.ts.
 *
 * Handlers stay where they were in server-mvp.ts; only their registration
 * line changes. Validation deliberately does NOT replace `req.body` /
 * `req.query` with the parsed value: handlers keep reading the raw input they
 * always read, so this change cannot alter how an accepted request behaves.
 */
import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { z } from 'zod';
import { formatZodError } from '../utils/zod-error-format';
import logger from '../utils/log';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';
export type InputLocation = 'params' | 'query' | 'body';

export interface ResponseDefinition {
  description: string;
  /** Body schema. Omit for a response without a body. */
  schema?: z.ZodType;
  /** Defaults to application/json. Non-JSON responses (CSV) are documented but not checked at runtime. */
  contentType?: string;
  /** Response headers worth documenting (name -> description). */
  headers?: Record<string, string>;
  /** Example body, copied into the OpenAPI document. */
  example?: unknown;
}

/**
 * Maps a validation failure on one input field to the legacy error code and
 * message the handler used to return for it, so clients (and existing tests)
 * that branch on `code` keep working after validation moved out of the handler.
 */
export interface InputErrorRule {
  in: InputLocation;
  /** Top-level field name; omit to match any issue in that location. */
  field?: string;
  /** `missing` = undefined, null or ''; `invalid` = present but rejected. Omit for both. */
  when?: 'missing' | 'invalid';
  code: string;
  error: string;
  /** HTTP status for this failure; defaults to 400. */
  status?: number;
}

export interface RouteDefinition {
  method: HttpMethod;
  /** Express-style path, e.g. /api/invoices/:id. */
  path: string;
  operationId: string;
  summary: string;
  description?: string;
  tags: string[];
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodType;
  bodyExample?: unknown;
  /** Request headers worth documenting (name -> description). */
  headers?: Record<string, { description: string; required?: boolean; schema?: z.ZodType }>;
  responses: Record<number, ResponseDefinition>;
  inputErrors?: InputErrorRule[];
}

/** Identity helper that keeps literal types and gives editors completion. */
export function defineRoute<T extends RouteDefinition>(definition: T): T {
  return definition;
}

/** `/api/invoices/:id` -> `/api/invoices/{id}` (OpenAPI path template). */
export function toOpenApiPath(expressPath: string): string {
  return expressPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

export function routeKey(method: string, expressPath: string): string {
  return `${method.toUpperCase()} ${expressPath}`;
}

// ---------------------------------------------------------------------------
// Error envelope
// ---------------------------------------------------------------------------

/**
 * Fallback `code` for error bodies that never carried one. Existing codes are
 * always kept; this only fills the gap so every error has a machine-readable
 * code.
 */
export function defaultErrorCode(status: number): string {
  switch (status) {
    case 400: return 'BAD_REQUEST';
    case 401: return 'UNAUTHORIZED';
    case 403: return 'FORBIDDEN';
    case 404: return 'NOT_FOUND';
    case 409: return 'CONFLICT';
    case 429: return 'RATE_LIMITED';
    case 503: return 'SERVICE_UNAVAILABLE';
    default: return status >= 500 ? 'INTERNAL_ERROR' : 'ERROR';
  }
}

/**
 * Normalise an error body into the uniform envelope. The result is a
 * superset of the input: `code`, `error`, `reason`, `fields`, `retryAfter`...
 * are all kept as they were.
 */
export function toErrorEnvelope(
  body: Record<string, unknown>,
  status: number,
  requestId: string | undefined,
): Record<string, unknown> {
  return {
    ...body,
    success: false,
    code: typeof body.code === 'string' && body.code ? body.code : defaultErrorCode(status),
    error: typeof body.error === 'string' && body.error ? body.error : 'Request failed',
    requestId: requestId ?? '',
  };
}

// ---------------------------------------------------------------------------
// Contract recording (test only)
// ---------------------------------------------------------------------------

export interface ContractViolation {
  operationId: string;
  method: string;
  path: string;
  status: number;
  problem: string;
}

const violations: ContractViolation[] = [];
const exercised = new Set<string>();

/** Response bodies are checked only under test, so production pays nothing. */
function shouldCheckResponses(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.OPENAPI_CHECK_RESPONSES === 'true';
}

export function getContractViolations(): readonly ContractViolation[] {
  return violations;
}

/** `operationId status` pairs that sent a JSON body during this process. */
export function getExercisedResponses(): ReadonlySet<string> {
  return exercised;
}

export function resetContractRecording(): void {
  violations.length = 0;
  exercised.clear();
}

function checkResponse(def: RouteDefinition, status: number, body: unknown): void {
  exercised.add(`${def.operationId} ${status}`);
  const declared = def.responses[status];
  const base = { operationId: def.operationId, method: def.method, path: def.path, status };
  if (!declared) {
    violations.push({ ...base, problem: `status ${status} is not declared` });
    return;
  }
  if (!declared.schema) return;
  const result = declared.schema.safeParse(body);
  if (!result.success) {
    violations.push({
      ...base,
      problem: result.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; '),
    });
  }
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

/** Wraps res.json so every body this route sends goes through the envelope (and the contract check). */
function responseMiddleware(def: RouteDefinition): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      let outgoing = body;
      const status = res.statusCode;
      if (
        status >= 400 &&
        body !== null &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        (body as Record<string, unknown>).success === false
      ) {
        outgoing = toErrorEnvelope(body as Record<string, unknown>, status, req.requestId);
      }
      if (shouldCheckResponses()) checkResponse(def, status, outgoing);
      return originalJson(outgoing);
    }) as Response['json'];
    next();
  };
}

function isMissing(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function validationMiddleware(def: RouteDefinition): RequestHandler {
  const checks: Array<[InputLocation, z.ZodType]> = [];
  if (def.params) checks.push(['params', def.params]);
  if (def.query) checks.push(['query', def.query]);
  if (def.body) checks.push(['body', def.body]);

  return (req: Request, res: Response, next: NextFunction) => {
    for (const [location, schema] of checks) {
      // express.json leaves req.body undefined for a request without a body.
      const raw = (req as unknown as Record<string, unknown>)[location] ?? (location === 'body' ? {} : undefined);
      const result = schema.safeParse(raw);
      if (result.success) continue;

      const issue = result.error.issues[0];
      const field = issue?.path.length ? String(issue.path[0]) : undefined;
      const value =
        field !== undefined && raw && typeof raw === 'object'
          ? (raw as Record<string, unknown>)[field]
          : raw;
      const rule = def.inputErrors?.find(
        (candidate) =>
          candidate.in === location &&
          (candidate.field === undefined || candidate.field === field) &&
          (candidate.when === undefined || (candidate.when === 'missing') === isMissing(value)),
      );
      // Handlers used to log their own validation failures; keep one log line
      // per rejected request. Only field names go in it, never input values,
      // so customer emails and other payload data cannot leak into logs.
      logger.warn('Request validation failed', {
        requestId: req.requestId,
        operationId: def.operationId,
        location,
        fieldNames: [...new Set(result.error.issues.map((i) => i.path.join('.') || '_root'))],
        code: rule?.code ?? 'VALIDATION_FAILED',
      });
      if (rule) {
        return res.status(rule.status ?? 400).json({ success: false, code: rule.code, error: rule.error });
      }
      const formatted = formatZodError(result.error);
      return res.status(400).json({
        success: false,
        code: 'VALIDATION_FAILED',
        error: formatted.error,
        fields: formatted.fields,
      });
    }
    next();
  };
}

type RouteTarget = Pick<Router, HttpMethod>;

const registered: RouteDefinition[] = [];

/** Definitions registered on a live app/router in this process (contract test uses it). */
export function getRegisteredDefinitions(): readonly RouteDefinition[] {
  return registered;
}

/**
 * Register `def` on an app or router. `handlers` are the route's middlewares
 * followed by the handler; input validation runs right before the last one,
 * so route middlewares such as rate limiters still see (and count) every
 * request exactly as before.
 *
 * `mountPath` is the prefix a Router is mounted at (e.g. '/api'); the route is
 * registered at `def.path` minus that prefix.
 */
export function registerRoute(
  target: RouteTarget,
  def: RouteDefinition,
  ...handlers: RequestHandler[]
): void {
  registerMountedRoute(target, '', def, ...handlers);
}

export function registerMountedRoute(
  target: RouteTarget,
  mountPath: string,
  def: RouteDefinition,
  ...handlers: RequestHandler[]
): void {
  if (!def.path.startsWith(mountPath)) {
    throw new Error(`${def.operationId}: path ${def.path} is not under mount ${mountPath}`);
  }
  if (handlers.length === 0) throw new Error(`${def.operationId}: no handler`);
  const middlewares = handlers.slice(0, -1);
  const handler = handlers[handlers.length - 1];
  registered.push(def);
  (target[def.method] as (path: string, ...h: RequestHandler[]) => unknown).call(
    target,
    def.path.slice(mountPath.length),
    responseMiddleware(def),
    ...middlewares,
    validationMiddleware(def),
    handler,
  );
}
