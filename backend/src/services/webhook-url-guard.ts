// SSRF and rebinding protection for per-seller webhook destinations (#1258).
//
// Validation resolves the hostname once and returns a pinned IP. Delivery
// connects only to that pinned IP (with the original Host header and TLS
// servername), so a DNS answer that changes after validation cannot redirect
// the request into a private network.
import dns from 'dns';
import net from 'net';
import { getConfig } from '../config/env';

export type WebhookUrlErrorCode =
  | 'invalid_url'
  | 'insecure_scheme'
  | 'credentials_not_allowed'
  | 'blocked_host'
  | 'blocked_address'
  | 'self_target'
  | 'dns_failure';

export interface WebhookUrlGuardOptions {
  /** Allow plain http only when explicitly enabled (development). */
  allowInsecureHttp?: boolean;
  /** Resolver override used by tests. Returns IP address strings. */
  resolver?: (hostname: string) => Promise<string[]>;
  /** URLs that belong to the API itself and must never be targeted. */
  selfUrls?: string[];
}

export interface ValidatedWebhookUrl {
  ok: true;
  url: string;
  hostname: string;
  port: number;
  pinnedIp: string;
  addresses: string[];
}

export interface RejectedWebhookUrl {
  ok: false;
  code: WebhookUrlErrorCode;
  error: string;
}

export type WebhookUrlValidationResult =
  | ValidatedWebhookUrl
  | RejectedWebhookUrl;

function ipv4ToBytes(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    bytes.push(value);
  }
  return bytes;
}

/**
 * Parse loose IPv4 forms: decimal (`2130706433`), octal (`0177.0.0.1`),
 * hex (`0x7f.0.0.1`), and short forms (`127.1`). Returns a dotted quad.
 */
export function parseLooseIpv4(host: string): string | null {
  if (!host) return null;
  const trimmed = host.trim().replace(/\.$/, '');
  if (!/^[0-9a-fA-FxX.]+$/.test(trimmed)) return null;
  if (trimmed.includes(':')) return null;
  const parts = trimmed.split('.');
  if (parts.length === 0 || parts.length > 4) return null;

  const numbers: number[] = [];
  for (const part of parts) {
    if (part === '') return null;
    let base = 10;
    let digits = part;
    if (/^0x/i.test(part)) {
      base = 16;
      digits = part.slice(2);
      if (digits === '') return null;
    } else if (/^0[0-7]+$/.test(part)) {
      base = 8;
      digits = part.slice(1);
    }
    if (!/^[0-9a-fA-F]+$/.test(digits)) return null;
    const value = parseInt(digits, base);
    if (!Number.isFinite(value) || value < 0) return null;
    numbers.push(value);
  }

  const lastLimit = parts.length === 1 ? 2 ** 32 : parts.length === 2 ? 2 ** 24 : parts.length === 3 ? 2 ** 16 : 256;
  for (let i = 0; i < numbers.length - 1; i += 1) {
    if (numbers[i] > 255) return null;
  }
  if (numbers[numbers.length - 1] >= lastLimit) return null;

  let value: number;
  if (numbers.length === 1) {
    value = numbers[0];
  } else if (numbers.length === 2) {
    value = numbers[0] * 2 ** 24 + numbers[1];
  } else if (numbers.length === 3) {
    value = numbers[0] * 2 ** 24 + numbers[1] * 2 ** 16 + numbers[2];
  } else {
    value = ((numbers[0] << 24) >>> 0) + (numbers[1] << 16) + (numbers[2] << 8) + numbers[3];
  }
  const a = (value >>> 24) & 0xff;
  const b = (value >>> 16) & 0xff;
  const c = (value >>> 8) & 0xff;
  const d = value & 0xff;
  return `${a}.${b}.${c}.${d}`;
}

function expandIpv6(ip: string): number[] | null {
  let address = ip.trim().toLowerCase();
  const zone = address.indexOf('%');
  if (zone !== -1) address = address.slice(0, zone);
  if (!address.includes(':')) return null;

  // IPv4 tail e.g. ::ffff:127.0.0.1
  const lastColon = address.lastIndexOf(':');
  const tail = address.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToBytes(tail);
    if (!v4) return null;
    const hexA = ((v4[0] << 8) | v4[1]).toString(16);
    const hexB = ((v4[2] << 8) | v4[3]).toString(16);
    address = `${address.slice(0, lastColon + 1)}${hexA}:${hexB}`;
  }

  const halves = address.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (part === '') return [];
    const groups: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      groups.push(parseInt(group, 16));
    }
    return groups;
  };
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!left || !right) return null;

  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }
  if (groups.length !== 8) return null;

  const bytes: number[] = [];
  for (const group of groups) {
    bytes.push((group >> 8) & 0xff, group & 0xff);
  }
  return bytes;
}

function isBlockedIpv4Bytes(bytes: number[]): boolean {
  const [a, b] = bytes;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT/metadata
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && bytes[2] === 0) return true;
  if (a === 192 && b === 0 && bytes[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && bytes[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && bytes[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

/** Return true when an IP address (v4 or v6, incl. IPv4-mapped) is blocked. */
export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '');
  const v4 = ipv4ToBytes(ip);
  if (v4) return isBlockedIpv4Bytes(v4);

  const bytes = expandIpv6(ip);
  if (!bytes) {
    // Hostnames and unparseable values are not trusted as public IPs.
    return true;
  }

  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) addresses:
  // classify the embedded IPv4 address.
  const mapped =
    bytes.slice(0, 10).every((byte) => byte === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff;
  const compatible = bytes.slice(0, 12).every((byte) => byte === 0);
  if (mapped || compatible) {
    return isBlockedIpv4Bytes(bytes.slice(12));
  }

  // Only global unicast 2000::/3 is allowed; this blocks ::, ::1, ULA
  // (fc00::/7 incl. fd00:ec2::254), link-local fe80::/10, multicast ff00::/8,
  // and NAT64 64:ff9b::/96.
  if ((bytes[0] & 0xe0) !== 0x20) return true;
  // 2001:db8::/32 documentation range.
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) {
    return true;
  }
  // 2001::/32 Teredo and 2002::/16 6to4 can tunnel private IPv4.
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) {
    return true;
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true;
  return false;
}

function normalizeHostname(hostname: string): string {
  let host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  host = host.replace(/\.$/, '');
  const loose = parseLooseIpv4(host);
  if (loose) return loose;
  return host;
}

function defaultResolver(hostname: string): Promise<string[]> {
  return dns.promises
    .lookup(hostname, { all: true, verbatim: true })
    .then((results) =>
      results.map((entry) =>
        typeof entry === 'string' ? entry : entry.address,
      ),
    );
}

let testResolver: ((hostname: string) => Promise<string[]>) | null = null;

/** Override DNS resolution in tests. Pass null to restore the real resolver. */
export function setWebhookResolverForTests(
  resolver: ((hostname: string) => Promise<string[]>) | null,
): void {
  testResolver = resolver;
}

export function defaultSelfUrls(): string[] {
  const config = getConfig();
  const candidates = [
    config.apiPublicUrl,
    config.publicUrl,
    config.appUrl,
    config.selfUrl,
  ];
  return candidates.filter((value): value is string => Boolean(value && value.trim()));
}

function originKey(url: URL): string {
  const scheme = url.protocol;
  const defaultPort = scheme === 'https:' ? 443 : 80;
  const port = url.port ? Number(url.port) : defaultPort;
  return `${scheme}//${url.hostname.toLowerCase()}:${port}`;
}

/**
 * Validate a destination URL. Rejects non-http(s) schemes, credentials,
 * private/loopback/link-local/metadata targets, obfuscated IPv4 notations,
 * IPv6-mapped IPv4, and the API's own URL. Resolves DNS at most once and
 * returns the pinned IP for delivery.
 */
export async function validateWebhookUrl(
  rawUrl: string,
  options: WebhookUrlGuardOptions = {},
): Promise<WebhookUrlValidationResult> {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return { ok: false, code: 'invalid_url', error: 'Webhook URL is required.' };
  }
  const input = rawUrl.trim();
  if (/[\u0000-\u001f\u007f\s]/.test(input)) {
    return { ok: false, code: 'invalid_url', error: 'Webhook URL contains invalid characters.' };
  }

  // Capture the raw authority before WHATWG URL normalisation so obfuscated
  // decimal/octal/hex IPv4 hosts cannot slip through normalisation.
  const authorityMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]+)/.exec(input);
  if (!authorityMatch) {
    return { ok: false, code: 'invalid_url', error: 'Webhook URL is not valid.' };
  }
  const authority = authorityMatch[1];
  const atIndex = authority.lastIndexOf('@');
  if (atIndex !== -1) {
    return {
      ok: false,
      code: 'credentials_not_allowed',
      error: 'Webhook URL must not contain credentials.',
    };
  }

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, code: 'invalid_url', error: 'Webhook URL is not valid.' };
  }

  const allowInsecure =
    options.allowInsecureHttp ??
    getConfig().nodeEnv === 'development';
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, code: 'insecure_scheme', error: 'Webhook URL must use https.' };
  }
  if (url.protocol !== 'https:' && !allowInsecure) {
    return {
      ok: false,
      code: 'insecure_scheme',
      error: 'Webhook URL must use https outside development.',
    };
  }
  if (!url.hostname) {
    return { ok: false, code: 'invalid_url', error: 'Webhook URL has no host.' };
  }

  const rawHostPart = authority.replace(/:\d+$/, '');
  const hostWithBrackets = url.hostname;
  const hostname = normalizeHostname(hostWithBrackets);
  const rawHostLoose = parseLooseIpv4(rawHostPart.replace(/^\[|\]$/g, ''));
  if (rawHostLoose && rawHostLoose !== hostname && !hostWithBrackets.startsWith('[')) {
    // The raw authority used an obfuscated IPv4 form. Validate the parsed
    // address directly and reject it when it points at a blocked range.
    if (isBlockedIp(rawHostLoose)) {
      return { ok: false, code: 'blocked_address', error: 'Webhook URL targets a private or reserved address.' };
    }
  }

  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata' ||
    hostname === 'instance-data'
  ) {
    return { ok: false, code: 'blocked_host', error: 'Webhook URL targets a blocked host.' };
  }

  // Block the API's own URL.
  const selfUrls = [...(options.selfUrls ?? []), ...defaultSelfUrls()];
  const targetOrigin = originKey(url);
  for (const selfUrl of selfUrls) {
    try {
      if (originKey(new URL(selfUrl)) === targetOrigin) {
        return { ok: false, code: 'self_target', error: 'Webhook URL cannot target the API itself.' };
      }
    } catch {
      // Ignore malformed self URLs.
    }
  }

  const literalIpv6 = hostWithBrackets.startsWith('[') || hostname.includes(':');
  let pinnedIp: string | undefined;
  let addresses: string[] = [];

  if (literalIpv6 || ipv4ToBytes(hostname)) {
    if (isBlockedIp(hostname)) {
      return { ok: false, code: 'blocked_address', error: 'Webhook URL targets a private or reserved address.' };
    }
    pinnedIp = hostname;
    addresses = [hostname];
  } else {
    const resolver = options.resolver ?? testResolver ?? defaultResolver;
    try {
      addresses = await resolver(hostname);
    } catch {
      return { ok: false, code: 'dns_failure', error: 'Webhook hostname could not be resolved.' };
    }
    if (!addresses || addresses.length === 0) {
      return { ok: false, code: 'dns_failure', error: 'Webhook hostname could not be resolved.' };
    }
    const normalizedAddresses = addresses.map((address) => normalizeHostname(address));
    for (const address of normalizedAddresses) {
      if (isBlockedIp(address)) {
        return { ok: false, code: 'blocked_address', error: 'Webhook hostname resolves to a private or reserved address.' };
      }
    }
    pinnedIp = normalizedAddresses[0];
    addresses = normalizedAddresses;
  }

  if (!pinnedIp) {
    return { ok: false, code: 'dns_failure', error: 'Webhook hostname could not be resolved.' };
  }

  const parsedPort = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!net.isIP(pinnedIp)) {
    return { ok: false, code: 'blocked_address', error: 'Webhook address is not a valid IP.' };
  }

  return {
    ok: true,
    url: url.toString(),
    hostname,
    port: parsedPort,
    pinnedIp,
    addresses,
  };
}

export function describeGuardFailure(result: RejectedWebhookUrl): string {
  return `${result.code}: ${result.error}`;
}
