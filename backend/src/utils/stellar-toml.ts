/**
 * Server-side lookup that confirms an issued asset's issuer publishes it in its
 * stellar.toml (the "verified issuer" badge on the pay page).
 *
 * It runs on the API, not in the browser, so the page's CSP does not need to
 * allow connections to arbitrary issuer domains and the issuer's server never
 * sees the payer's IP address. The fetch is HTTPS only, refuses redirects,
 * rejects hosts that are not public names, is capped in size and time, and its
 * result (including "no match") is cached.
 */
import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';

export const TOML_TIMEOUT_MS = 4000;
export const TOML_MAX_BYTES = 100 * 1024;
export const TOML_CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;

export class IssuerDomainError extends Error {}

export interface ResolvedAddress {
  address: string;
  family: number;
}
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface IssuerDomainDeps {
  /** Returns the issuer account's `home_domain`, if any. */
  loadHomeDomain: (issuer: string) => Promise<string | undefined>;
  fetchImpl?: typeof fetch;
  resolve?: Resolver;
  now?: () => number;
}

const defaultResolver: Resolver = (hostname) => dns.lookup(hostname, { all: true });

/** True for loopback, private, link-local, unspecified, CGNAT and multicast ranges. */
export function isNonPublicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) return isNonPublicAddress(lower.slice(7));
  return (
    lower === '::' || lower === '::1' ||
    lower.startsWith('fc') || lower.startsWith('fd') ||
    lower.startsWith('fe8') || lower.startsWith('fe9') ||
    lower.startsWith('fea') || lower.startsWith('feb') ||
    lower.startsWith('ff')
  );
}

/** A home domain must be a dotted DNS name, not an IP, port or internal name. */
export function isAcceptableDomain(domain: string): boolean {
  if (domain.length > 253 || isIP(domain) !== 0) return false;
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain)) {
    return false;
  }
  return !/\.(local|localhost|internal|lan|home|corp|test|invalid)$/i.test(domain);
}

export function hasMatchingCurrency(toml: string, assetCode: string, issuer: string): boolean {
  return toml.split('[[CURRENCIES]]').slice(1).some((currency) => {
    const code = currency.match(/^\s*code\s*=\s*"([^"]+)"\s*(?:#.*)?$/m)?.[1];
    const currencyIssuer = currency.match(/^\s*issuer\s*=\s*"([^"]+)"\s*(?:#.*)?$/m)?.[1];
    return code === assetCode && currencyIssuer === issuer;
  });
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new IssuerDomainError('stellar.toml is too large');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new IssuerDomainError('stellar.toml is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const cache = new Map<string, { value: string | null; expires: number }>();

export function clearIssuerDomainCache(): void {
  cache.clear();
}

/** Returns the issuer's verified home domain, or null when it does not verify. */
export async function lookupIssuerDomain(
  assetCode: string,
  issuer: string,
  deps: IssuerDomainDeps,
): Promise<string | null> {
  const now = deps.now ?? Date.now;
  const key = `${assetCode}:${issuer}`;
  const hit = cache.get(key);
  if (hit && hit.expires > now()) return hit.value;

  const value = await resolveIssuerDomain(assetCode, issuer, deps);
  if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  cache.set(key, { value, expires: now() + TOML_CACHE_TTL_MS });
  return value;
}

async function resolveIssuerDomain(
  assetCode: string,
  issuer: string,
  deps: IssuerDomainDeps,
): Promise<string | null> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const resolve = deps.resolve ?? defaultResolver;

  const domain = (await deps.loadHomeDomain(issuer))?.trim();
  if (!domain || !isAcceptableDomain(domain)) return null;

  const addresses = await resolve(domain);
  if (addresses.length === 0 || addresses.some((a) => isNonPublicAddress(a.address))) {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TOML_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`https://${domain}/.well-known/stellar.toml`, {
      signal: controller.signal,
      redirect: 'error',
      headers: { Accept: 'text/plain' },
    });
    if (!response.ok) {
      throw new IssuerDomainError(`Failed to load stellar.toml (${response.status})`);
    }
    const toml = await readCapped(response, TOML_MAX_BYTES);
    return hasMatchingCurrency(toml, assetCode, issuer) ? domain : null;
  } finally {
    clearTimeout(timer);
  }
}
