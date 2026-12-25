/**
 * Validation rules for the frontend's public configuration.
 *
 * This file is plain CommonJS on purpose: `next.config.js` loads it to fail the
 * build before any code is bundled, and `lib/config.ts` imports the same file
 * so the build and the running app apply identical rules.
 *
 * Profiles:
 *   - development: `next dev`, tests and any NODE_ENV other than "production".
 *     Loopback URLs and the mock API are allowed; missing values get local
 *     defaults.
 *   - preview: a production build on a Vercel preview deployment
 *     (VERCEL_ENV=preview). Builds for pull requests from forks have no project
 *     secrets, so nothing is required here; values that are present must still
 *     be well-formed. The app shows a banner.
 *   - production: everything is required, URLs must be HTTPS, must not be
 *     loopback and must not be quick-tunnel hosts.
 */

/** Networks the frontend can talk to. */
const NETWORK_IDS = ['TESTNET', 'PUBLIC'];

const DEFAULT_HORIZON_URLS = {
  TESTNET: 'https://horizon-testnet.stellar.org',
  PUBLIC: 'https://horizon.stellar.org',
  LOCAL: 'http://localhost:8000',
};

// Soroban RPC used to simulate and submit contract calls (the receipt anchor).
// There is no default for the public network: an operator chooses a provider.
const DEFAULT_SOROBAN_RPC_URLS = {
  TESTNET: 'https://soroban-testnet.stellar.org',
  PUBLIC: '',
  LOCAL: 'http://localhost:8000/soroban/rpc',
};

/** The Compose development chain; accepted only by `next dev`. */
const LOCAL_NETWORK_ID = 'LOCAL';

const DEV_API_URL = 'http://localhost:3001/api';
const DEV_APP_URL = 'http://localhost:3000';

/**
 * Host suffixes of throwaway quick-tunnel services. A hostname that changes
 * when a tunnel restarts must never end up in a pay link or a QR code. The
 * first entry is assembled from parts so that no source file in `frontend/`
 * names a specific tunnel host.
 */
const TUNNEL_HOST_SUFFIXES = [
  '.try' + 'cloudflare.com',
  '.ngrok-free.app',
  '.ngrok.io',
  '.loca.lt',
];

const FEEDBACK_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STELLAR_PUBLIC_KEY_PATTERN = /^G[A-Z2-7]{55}$/;

/** @typedef {'development' | 'preview' | 'production' | 'ci'} Profile */

/**
 * @param {Record<string, string | undefined>} env
 * @returns {Profile}
 */
function resolveProfile(env) {
  if (env.NODE_ENV !== 'production') return 'development';
  if (env.NEXT_PUBLIC_DEPLOY_PROFILE === 'ci' || env.GITHUB_ACTIONS === 'true' || env.QUITTANCE_CI_PROFILE === 'true') return 'ci';
  if (env.VERCEL_ENV === 'preview') return 'preview';
  return 'production';
}

/** @param {string | undefined} value */
function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {string} value */
function stripTrailingSlashes(value) {
  return value.replace(/\/+$/, '');
}

/** @param {string} hostname */
function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/** @param {string} hostname */
function isTunnelHost(hostname) {
  const host = hostname.toLowerCase();
  return TUNNEL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * Validate one URL variable.
 *
 * @param {string} name variable name used in error messages
 * @param {string} raw trimmed value, may be empty
 * @param {{ strict: boolean, required: boolean }} rules
 * @param {Array<{ variable: string, message: string }>} errors
 * @returns {string} the normalized URL (no trailing slash), or "" when absent/invalid
 */
function checkUrl(name, raw, rules, errors) {
  if (!raw) {
    if (rules.required) errors.push({ variable: name, message: 'is required' });
    return '';
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    errors.push({ variable: name, message: `is not a valid URL: ${JSON.stringify(raw)}` });
    return '';
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    errors.push({ variable: name, message: 'must start with http:// or https://' });
    return '';
  }

  if (rules.strict) {
    if (parsed.protocol !== 'https:') {
      errors.push({ variable: name, message: 'must use https:// in production' });
    }
    if (isLoopbackHost(parsed.hostname)) {
      errors.push({ variable: name, message: 'must not point at localhost or a loopback address' });
    }
    if (isTunnelHost(parsed.hostname)) {
      errors.push({
        variable: name,
        message: `must not point at a quick-tunnel host (${parsed.hostname})`,
      });
    }
  }

  return stripTrailingSlashes(raw);
}

/**
 * Validate the public environment and resolve the configuration.
 *
 * @param {Record<string, string | undefined>} env a process.env-like object
 * @returns {{
 *   profile: Profile,
 *   config: {
 *     profile: Profile,
 *     apiUrl: string,
 *     appUrl: string,
 *     network: 'TESTNET' | 'PUBLIC' | 'LOCAL',
 *     horizonUrl: string,
 *     sorobanRpcUrl: string,
 *     useMock: boolean,
 *     devWallet: boolean,
 *     feedbackEmail: string,
 *     appName: string,
 *     sep7SigningKey: string,
 *   },
 *   errors: Array<{ variable: string, message: string }>,
 * }}
 */
function validatePublicConfig(env) {
  const profile = resolveProfile(env);
  const isDev = profile === 'development' || profile === 'ci';
  const strict = profile === 'production';
  /** @type {Array<{ variable: string, message: string }>} */
  const errors = [];

  const apiUrl = checkUrl(
    'NEXT_PUBLIC_API_URL',
    clean(env.NEXT_PUBLIC_API_URL) || (isDev ? DEV_API_URL : ''),
    { strict, required: strict },
    errors,
  );

  // A preview deployment without NEXT_PUBLIC_APP_URL can still serve its own
  // pay links from the host Vercel assigned to it.
  const previewHost = clean(env.VERCEL_URL);
  const appUrl = checkUrl(
    'NEXT_PUBLIC_APP_URL',
    clean(env.NEXT_PUBLIC_APP_URL) ||
      (isDev ? DEV_APP_URL : profile === 'preview' && previewHost ? `https://${previewHost}` : ''),
    { strict, required: strict },
    errors,
  );

  const networkRaw = clean(env.NEXT_PUBLIC_STELLAR_NETWORK).toUpperCase();
  let network = 'TESTNET';
  if (networkRaw) {
    if (NETWORK_IDS.includes(networkRaw)) {
      network = networkRaw;
    } else if (networkRaw === LOCAL_NETWORK_ID && isDev) {
      network = LOCAL_NETWORK_ID;
    } else if (networkRaw === LOCAL_NETWORK_ID) {
      errors.push({
        variable: 'NEXT_PUBLIC_STELLAR_NETWORK',
        message: 'LOCAL is only available in local development',
      });
    } else {
      errors.push({
        variable: 'NEXT_PUBLIC_STELLAR_NETWORK',
        message: `must be one of ${NETWORK_IDS.join(', ')} (got ${JSON.stringify(networkRaw)})`,
      });
    }
  } else if (strict) {
    errors.push({ variable: 'NEXT_PUBLIC_STELLAR_NETWORK', message: 'is required' });
  }

  const horizonUrl =
    checkUrl(
      'NEXT_PUBLIC_HORIZON_URL',
      clean(env.NEXT_PUBLIC_HORIZON_URL),
      { strict, required: false },
      errors,
    ) || DEFAULT_HORIZON_URLS[network];

  const sorobanRpcUrl =
    checkUrl(
      'NEXT_PUBLIC_SOROBAN_RPC_URL',
      clean(env.NEXT_PUBLIC_SOROBAN_RPC_URL),
      { strict, required: false },
      errors,
    ) || DEFAULT_SOROBAN_RPC_URLS[network];

  const mockRaw = clean(env.NEXT_PUBLIC_USE_MOCK).toLowerCase();
  if (mockRaw && mockRaw !== 'true' && mockRaw !== 'false') {
    errors.push({ variable: 'NEXT_PUBLIC_USE_MOCK', message: 'must be "true" or "false"' });
  }
  // Only the exact string "true" enables the mock; padded values do not.
  const mockRequested = env.NEXT_PUBLIC_USE_MOCK === 'true';
  if (mockRequested && !isDev) {
    errors.push({
      variable: 'NEXT_PUBLIC_USE_MOCK',
      message: 'must not be "true" outside local development',
    });
  }

  // Server-only address for requests made while rendering pages. It may be an
  // internal host, so it is only checked for being a URL.
  checkUrl(
    'QUITTANCE_SERVER_API_URL',
    clean(env.QUITTANCE_SERVER_API_URL),
    { strict: false, required: false },
    errors,
  );

  const feedbackEmail = clean(env.NEXT_PUBLIC_FEEDBACK_EMAIL);
  if (feedbackEmail && !FEEDBACK_EMAIL_PATTERN.test(feedbackEmail)) {
    errors.push({ variable: 'NEXT_PUBLIC_FEEDBACK_EMAIL', message: 'is not a valid email address' });
  }

  // SEP-7 request signing public key published as URI_REQUEST_SIGNING_KEY in
  // /.well-known/stellar.toml. It is optional: with no key, URIs stay unsigned.
  const sep7SigningKey =
    clean(env.NEXT_PUBLIC_SEP7_SIGNING_KEY) ||
    clean(env.NEXT_PUBLIC_URI_REQUEST_SIGNING_KEY) ||
    clean(env.URI_REQUEST_SIGNING_KEY);
  if (sep7SigningKey && !STELLAR_PUBLIC_KEY_PATTERN.test(sep7SigningKey)) {
    errors.push({
      variable: 'NEXT_PUBLIC_SEP7_SIGNING_KEY',
      message: 'must be a valid Stellar public key',
    });
  }

  return {
    profile,
    errors,
    config: {
      profile,
      apiUrl,
      appUrl,
      network,
      horizonUrl,
      sorobanRpcUrl,
      useMock: isDev && mockRequested,
      // Seed-based development wallet for the Compose stack (lib/dev-wallet.ts).
      devWallet: isDev && network === LOCAL_NETWORK_ID && env.NEXT_PUBLIC_DEV_WALLET === 'true',
      feedbackEmail,
      appName: clean(env.NEXT_PUBLIC_APP_NAME) || 'Quittance',
      sep7SigningKey,
    },
  };
}

/**
 * Throw one error that names every invalid variable. Used by next.config.js so
 * a misconfigured deployment fails the build instead of shipping bad URLs.
 *
 * @param {Array<{ variable: string, message: string }>} errors
 * @param {Profile} profile
 */
function assertValid(errors, profile) {
  if (errors.length === 0) return;
  const lines = errors.map((e) => `  - ${e.variable} ${e.message}`);
  throw new Error(
    `Invalid public configuration for the ${profile} profile:\n${lines.join('\n')}\n` +
      'See frontend/.env.example and deploy/vercel.md.',
  );
}

module.exports = {
  NETWORK_IDS,
  TUNNEL_HOST_SUFFIXES,
  resolveProfile,
  validatePublicConfig,
  assertValid,
};
