/**
 * Content-Security-Policy and the other response headers, built from the
 * validated public configuration. CommonJS so `next.config.js` (static headers)
 * and `middleware.ts` (per-request CSP with a script nonce) share one source.
 */

const ANALYTICS_CONNECT = 'https://vitals.vercel-insights.com';
const FRIENDBOT = 'https://friendbot.stellar.org';
const ASSET_LOGO_HOSTS = ['https://assets.coingecko.com'];

function originOf(url) {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * @param {{ nonce: string, config: { profile: string, apiUrl: string, horizonUrl: string, sorobanRpcUrl?: string },
 *           reportUri?: string }} options
 * @returns {string}
 */
function buildCsp({ nonce, config, reportUri = '/api/csp-report' }) {
  const isDev = config.profile === 'development';
  const connect = new Set(["'self'", FRIENDBOT, ANALYTICS_CONNECT]);
  for (const origin of [
    originOf(config.apiUrl),
    originOf(config.horizonUrl),
    originOf(config.sorobanRpcUrl),
  ]) {
    if (origin) connect.add(origin);
  }
  // Next's dev server needs eval (React refresh) and a websocket for HMR; none
  // of that reaches production.
  const script = ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"];
  if (isDev) {
    script.push("'unsafe-eval'");
    connect.add('ws:');
    connect.add('http://localhost:*');
  }

  const directives = {
    'default-src': ["'self'"],
    'script-src': script,
    // Inline styles: React `style` attributes and Next's critical CSS. Scripts,
    // which are what an injected payload needs, stay nonce-only.
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:', 'blob:', ...ASSET_LOGO_HOSTS],
    'font-src': ["'self'", 'data:'],
    'connect-src': [...connect],
    'worker-src': ["'self'", 'blob:'],
    'manifest-src': ["'self'"],
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
  };
  if (!isDev) directives['upgrade-insecure-requests'] = [];
  directives['report-uri'] = [reportUri];

  return Object.entries(directives)
    .map(([name, values]) => (values.length ? `${name} ${values.join(' ')}` : name))
    .join('; ');
}

/** Headers that do not vary per request (applied to every route). */
function staticHeaders(config) {
  const headers = [
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    {
      key: 'Permissions-Policy',
      value:
        'camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=(), ' +
        'serial=(), accelerometer=(), gyroscope=(), magnetometer=(), interest-cohort=()',
    },
  ];
  if (config.profile === 'production') {
    headers.push({
      key: 'Strict-Transport-Security',
      value: 'max-age=63072000; includeSubDomains',
    });
  }
  return headers;
}

/** 'enforce' only when CSP_MODE=enforce; Report-Only is the safe default. */
function cspHeaderName(mode) {
  return mode === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only';
}

module.exports = { buildCsp, staticHeaders, cspHeaderName };
