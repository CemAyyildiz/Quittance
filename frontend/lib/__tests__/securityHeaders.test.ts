import { describe, expect, it } from 'vitest';
import { buildCsp, cspHeaderName, staticHeaders } from '../securityHeaders';

const production = {
  profile: 'production',
  apiUrl: 'https://api.example.com/api',
  horizonUrl: 'https://horizon-testnet.stellar.org',
};
const directive = (csp: string, name: string) =>
  csp.split('; ').find((d) => d.startsWith(`${name} `) || d === name);

describe('buildCsp', () => {
  const csp = buildCsp({ nonce: 'abc123', config: production });

  it('is restrictive by default', () => {
    expect(directive(csp, 'default-src')).toBe("default-src 'self'");
    expect(directive(csp, 'object-src')).toBe("object-src 'none'");
    expect(directive(csp, 'base-uri')).toBe("base-uri 'self'");
    expect(directive(csp, 'frame-ancestors')).toBe("frame-ancestors 'none'");
    expect(directive(csp, 'form-action')).toBe("form-action 'self'");
    expect(directive(csp, 'upgrade-insecure-requests')).toBeDefined();
  });

  it('scripts use the nonce and never unsafe-inline or unsafe-eval in production', () => {
    const script = directive(csp, 'script-src')!;
    expect(script).toContain("'nonce-abc123'");
    expect(script).not.toContain('unsafe-inline');
    expect(script).not.toContain('unsafe-eval');
  });

  it('connect-src lists exactly the API, Horizon, friendbot and analytics origins', () => {
    const connect = directive(csp, 'connect-src')!.split(' ').slice(1);
    expect(connect).toEqual(
      expect.arrayContaining([
        "'self'",
        'https://api.example.com',
        'https://horizon-testnet.stellar.org',
        'https://friendbot.stellar.org',
        'https://vitals.vercel-insights.com',
      ])
    );
    expect(connect).not.toContain('*');
    expect(connect.some((c) => c.startsWith('ws:') || c.includes('localhost'))).toBe(false);
  });

  it('img-src allows self, data:, blob: and the asset logo host only', () => {
    expect(directive(csp, 'img-src')).toBe(
      "img-src 'self' data: blob: https://assets.coingecko.com"
    );
  });

  it('reports violations', () => {
    expect(directive(csp, 'report-uri')).toBe('report-uri /api/csp-report');
  });

  it('uses a different nonce per call', () => {
    expect(buildCsp({ nonce: 'a', config: production })).not.toBe(
      buildCsp({ nonce: 'b', config: production })
    );
  });

  it('relaxes eval and websockets in development only', () => {
    const dev = buildCsp({
      nonce: 'n',
      config: { profile: 'development', apiUrl: 'http://localhost:3001/api', horizonUrl: 'https://horizon-testnet.stellar.org' },
    });
    expect(directive(dev, 'script-src')).toContain("'unsafe-eval'");
    expect(directive(dev, 'connect-src')).toContain('ws:');
    expect(directive(dev, 'upgrade-insecure-requests')).toBeUndefined();
    expect(directive(csp, 'script-src')).not.toContain('unsafe-eval');
  });

  it('allows the configured Soroban RPC origin', () => {
    const withRpc = buildCsp({
      nonce: 'n',
      config: { ...production, sorobanRpcUrl: 'https://soroban-testnet.stellar.org' },
    });
    expect(directive(withRpc, 'connect-src')).toContain('https://soroban-testnet.stellar.org');
  });

  it('ignores an unparsable API url instead of throwing', () => {
    expect(() => buildCsp({ nonce: 'n', config: { ...production, apiUrl: '' } })).not.toThrow();
  });
});

describe('staticHeaders', () => {
  const names = (c: { profile: string }) => staticHeaders(c as never).map((h) => h.key);

  it('always sends nosniff, referrer and permissions policies', () => {
    expect(names({ profile: 'preview' })).toEqual(
      expect.arrayContaining(['X-Content-Type-Options', 'Referrer-Policy', 'Permissions-Policy'])
    );
  });

  it('adds HSTS only in production', () => {
    expect(names({ profile: 'production' })).toContain('Strict-Transport-Security');
    expect(names({ profile: 'preview' })).not.toContain('Strict-Transport-Security');
    expect(names({ profile: 'development' })).not.toContain('Strict-Transport-Security');
  });

  it('turns off camera, microphone and geolocation', () => {
    const value = staticHeaders(production as never).find((h) => h.key === 'Permissions-Policy')!.value;
    expect(value).toContain('camera=()');
    expect(value).toContain('microphone=()');
    expect(value).toContain('geolocation=()');
  });
});

describe('cspHeaderName', () => {
  it('is Report-Only unless enforcement is explicitly requested', () => {
    expect(cspHeaderName(undefined)).toBe('Content-Security-Policy-Report-Only');
    expect(cspHeaderName('report-only')).toBe('Content-Security-Policy-Report-Only');
    expect(cspHeaderName('enforce')).toBe('Content-Security-Policy');
  });
});
