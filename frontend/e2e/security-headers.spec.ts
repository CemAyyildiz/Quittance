import { test, expect } from '@playwright/test';

// Response headers on the three kinds of page. Uses the request API, so no
// browser is needed; point PLAYWRIGHT_BASE_URL at a running frontend (the CSP
// mode is Report-Only unless CSP_MODE=enforce, so either header name is read).
const PAGES = ['/', '/pay/inv_security_headers_probe', '/dashboard'];

function csp(headers: Record<string, string>): string {
  return headers['content-security-policy'] ?? headers['content-security-policy-report-only'] ?? '';
}

for (const path of PAGES) {
  test.describe(`security headers on ${path}`, () => {
    test('sends a nonce-based CSP without unsafe-inline scripts', async ({ request }) => {
      const response = await request.get(path);
      const policy = csp(response.headers());
      expect(policy).toContain("default-src 'self'");
      expect(policy).toContain("object-src 'none'");
      expect(policy).toContain("base-uri 'self'");
      expect(policy).toContain("frame-ancestors 'none'");
      const script = policy.split('; ').find((d) => d.startsWith('script-src'))!;
      expect(script).toMatch(/'nonce-[A-Za-z0-9+/=]+'/);
      expect(script).not.toContain("'unsafe-inline'");
    });

    test('puts the nonce on every script tag in the page', async ({ request }) => {
      const response = await request.get(path);
      const nonce = csp(response.headers()).match(/'nonce-([^']+)'/)![1];
      const scripts = (await response.text()).match(/<script\b[^>]*>/g) ?? [];
      expect(scripts.length).toBeGreaterThan(0);
      for (const tag of scripts) expect(tag).toContain(`nonce="${nonce}"`);
    });

    test('uses a different nonce on every request', async ({ request }) => {
      const nonce = async () =>
        csp((await request.get(path)).headers()).match(/'nonce-([^']+)'/)?.[1];
      expect(await nonce()).not.toBe(await nonce());
    });

    test('sends the static hardening headers', async ({ request }) => {
      const headers = (await request.get(path)).headers();
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
      expect(headers['permissions-policy']).toContain('camera=()');
    });
  });
}

test('the CSP report endpoint accepts a report and returns 204', async ({ request }) => {
  const response = await request.post('/api/csp-report', {
    headers: { 'content-type': 'application/csp-report' },
    data: JSON.stringify({ 'csp-report': { 'violated-directive': 'script-src', 'blocked-uri': 'inline' } }),
  });
  expect(response.status()).toBe(204);
});
