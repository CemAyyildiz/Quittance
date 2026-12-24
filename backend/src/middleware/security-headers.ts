import type { NextFunction, Request, Response } from 'express';

/**
 * Response headers for the JSON API.
 *
 * The API never serves HTML, so it declines framing and sniffing outright, and
 * it marks every response `no-store`: the data is per-seller or per-invoice and
 * must not sit in a shared cache or the browser's back/forward store.
 * Handlers that set their own Cache-Control (the exports use `private,
 * no-store`) keep it.
 */
export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!res.getHeader('Cache-Control')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
}
