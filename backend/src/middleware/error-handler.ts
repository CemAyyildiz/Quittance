import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import {
  API_ERROR_REGISTRY,
  ApiErrorCode,
  AppError,
  buildErrorBody,
} from '../utils/api-errors';
import { formatZodError } from '../utils/zod-error-format';
import { error as logError, errorFields } from '../utils/log';

/**
 * Sends the one stable error envelope used by every API route:
 * `{ success: false, code, error, requestId, details? }`.
 */
export function sendError(
  req: Request,
  res: Response,
  code: ApiErrorCode,
  details?: unknown,
): void {
  if (res.headersSent) {
    return;
  }
  const requestId = req.requestId ?? '';
  res.status(API_ERROR_REGISTRY[code].status).json(buildErrorBody(code, requestId, details));
}

/** Resolves any thrown value to an API code and optional details. */
export function classifyError(error: unknown): {
  code: ApiErrorCode;
  details?: unknown;
  logOriginal: boolean;
} {
  if (error instanceof AppError) {
    const status = API_ERROR_REGISTRY[error.code].status;
    return { code: error.code, details: error.details, logOriginal: status >= 500 };
  }

  if (error instanceof z.ZodError) {
    return {
      code: 'VALIDATION_ERROR',
      details: formatZodError(error).fields,
      logOriginal: false,
    };
  }

  if (isMalformedJsonError(error)) {
    return { code: 'MALFORMED_JSON', logOriginal: false };
  }

  return { code: 'INTERNAL_ERROR', logOriginal: true };
}

function isMalformedJsonError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') {
    return false;
  }
  const candidate = error as { type?: unknown; status?: unknown; statusCode?: unknown };
  if (candidate.type === 'entity.parse.failed') {
    return true;
  }
  return (
    error instanceof SyntaxError &&
    (candidate.status === 400 || candidate.statusCode === 400)
  );
}

/**
 * Central error middleware. Every route failure ends here or in `sendError`.
 * 5xx responses never contain the original error message.
 */
export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const { code, details, logOriginal } = classifyError(err);

  if (logOriginal) {
    logError('Request failed', errorFields(err, { requestId: req.requestId, code }));
  }

  if (res.headersSent) {
    return;
  }

  sendError(req, res, code, details);
}

/** 404 fallback for any path that matched no route. */
export function notFoundHandler(req: Request, res: Response): void {
  sendError(req, res, 'ENDPOINT_NOT_FOUND');
}

export default { errorHandler, notFoundHandler, sendError, classifyError };
