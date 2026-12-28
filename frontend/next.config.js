/** @type {import('next').NextConfig} */
const { validatePublicConfig, assertValid } = require('./lib/publicConfig');
const { staticHeaders } = require('./lib/securityHeaders');

// Validate the public configuration before anything is bundled. A missing or
// unsafe value fails the build and names the variable; there is no fallback to
// a hosted default.
const { config, errors } = validatePublicConfig(process.env);

// `next lint` loads this file with NODE_ENV=production but bundles nothing, so
// it must not need a deployment's environment to run.
const isLint = process.argv.includes('lint');
if (!isLint) assertValid(errors, config.profile);

const nextConfig = {
  reactStrictMode: true,
  // Inline the validated, normalized values (no trailing slashes, defaults
  // applied) so every module reads exactly what was checked here.
  env: {
    NEXT_PUBLIC_API_URL: config.apiUrl,
    NEXT_PUBLIC_APP_URL: config.appUrl,
    NEXT_PUBLIC_STELLAR_NETWORK: config.network,
    NEXT_PUBLIC_HORIZON_URL: config.horizonUrl,
    NEXT_PUBLIC_SOROBAN_RPC_URL: config.sorobanRpcUrl,
    NEXT_PUBLIC_USE_MOCK: String(config.useMock),
    NEXT_PUBLIC_FEEDBACK_EMAIL: config.feedbackEmail,
    NEXT_PUBLIC_APP_NAME: config.appName,
    NEXT_PUBLIC_DEPLOY_PROFILE: config.profile,
  },
  // The per-request Content-Security-Policy (it needs a nonce) is set in
  // middleware.ts; everything that does not vary per request is here.
  async headers() {
    return [
      { source: '/:path*', headers: staticHeaders(config) },
      {
        source: '/.well-known/stellar.toml',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Content-Type', value: 'text/plain; charset=utf-8' },
        ],
      },
    ];
  },
  images: {
    domains: ['localhost', 'assets.coingecko.com'],
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'assets.coingecko.com',
        pathname: '/coins/images/**',
      },
    ],
  },
};

module.exports = nextConfig;
