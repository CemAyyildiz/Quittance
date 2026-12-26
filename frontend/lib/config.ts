/**
 * The frontend's single source of public configuration.
 *
 * Every URL and flag the browser bundle or the server-rendered pages need is
 * read here, validated by the same rules `next.config.js` applies at build
 * time (see `publicConfig.js`), and exposed as typed values. No other module
 * carries its own localhost default.
 *
 * Reading happens on each call, not at import time, so tests can change
 * `process.env` and a Next.js build still inlines the literal
 * `process.env.NEXT_PUBLIC_*` reads below.
 */
import { NETWORK_IDS, validatePublicConfig } from './publicConfig';

export { NETWORK_IDS };

export type PublicConfig = ReturnType<typeof validatePublicConfig>['config'];
export type DeployProfile = PublicConfig['profile'];
export type ConfigError = ReturnType<typeof validatePublicConfig>['errors'][number];

/** Read the public environment. Each key is a literal so Next.js can inline it. */
function readPublicEnv(): Record<string, string | undefined> {
  return {
    NODE_ENV: process.env.NODE_ENV,
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    NEXT_PUBLIC_STELLAR_NETWORK: process.env.NEXT_PUBLIC_STELLAR_NETWORK,
    NEXT_PUBLIC_HORIZON_URL: process.env.NEXT_PUBLIC_HORIZON_URL,
    NEXT_PUBLIC_SOROBAN_RPC_URL: process.env.NEXT_PUBLIC_SOROBAN_RPC_URL,
    NEXT_PUBLIC_USE_MOCK: process.env.NEXT_PUBLIC_USE_MOCK,
    NEXT_PUBLIC_DEPLOY_PROFILE: process.env.NEXT_PUBLIC_DEPLOY_PROFILE,
    NEXT_PUBLIC_DEV_WALLET: process.env.NEXT_PUBLIC_DEV_WALLET,
    NEXT_PUBLIC_FEEDBACK_EMAIL: process.env.NEXT_PUBLIC_FEEDBACK_EMAIL,
    NEXT_PUBLIC_APP_NAME: process.env.NEXT_PUBLIC_APP_NAME,
    NEXT_PUBLIC_SEP7_SIGNING_KEY: process.env.NEXT_PUBLIC_SEP7_SIGNING_KEY,
    NEXT_PUBLIC_URI_REQUEST_SIGNING_KEY: process.env.NEXT_PUBLIC_URI_REQUEST_SIGNING_KEY,
    URI_REQUEST_SIGNING_KEY: process.env.URI_REQUEST_SIGNING_KEY,
    QUITTANCE_SERVER_API_URL: process.env.QUITTANCE_SERVER_API_URL,
    // `next.config.js` records the profile it validated against; the Vercel
    // variables themselves are not available in the browser.
    VERCEL_ENV:
      process.env.NEXT_PUBLIC_DEPLOY_PROFILE === 'preview' ? 'preview' : undefined,
  };
}

/** The validated public configuration for the current environment. */
export function getPublicConfig(): PublicConfig {
  return validatePublicConfig(readPublicEnv()).config;
}

/**
 * Problems with the current environment. The build fails on these, so at run
 * time the list is empty for a deployed app; tests and `next dev` can read it.
 */
export function getPublicConfigErrors(): ConfigError[] {
  return validatePublicConfig(readPublicEnv()).errors;
}

/**
 * API base URL for requests made on the server (metadata for link previews).
 * `QUITTANCE_SERVER_API_URL` may name an internal address the browser cannot
 * reach; it is not prefixed `NEXT_PUBLIC_`, so it never reaches the bundle.
 */
export function getServerApiUrl(): string {
  const internal = (process.env.QUITTANCE_SERVER_API_URL ?? '').trim();
  return (internal || getPublicConfig().apiUrl).replace(/\/+$/, '');
}

/** True when the app is a preview deployment and should say so. */
export function isPreviewDeployment(): boolean {
  return getPublicConfig().profile === 'preview';
}
