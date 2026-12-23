import { NextResponse, type NextRequest } from 'next/server';
import { getPublicConfig } from '@/lib/config';
import { buildCsp, cspHeaderName } from '@/lib/securityHeaders';

/**
 * Sends the Content-Security-Policy with a fresh nonce on every page request.
 * Next reads the nonce from the request's CSP header and applies it to the
 * scripts it renders, so no 'unsafe-inline' is needed for scripts.
 *
 * CSP_MODE=enforce turns it from Report-Only into enforcing (see
 * deploy/vercel.md); violations are reported to /api/csp-report either way.
 */
export function middleware(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const csp = buildCsp({ nonce, config: getPublicConfig() });
  const headerName = cspHeaderName(process.env.CSP_MODE);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set(headerName, csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set(headerName, csp);
  return response;
}

export const config = {
  matcher: [
    {
      source: '/((?!api|_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
