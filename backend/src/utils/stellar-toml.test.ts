import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TOML_MAX_BYTES,
  clearIssuerDomainCache,
  isAcceptableDomain,
  isNonPublicAddress,
  lookupIssuerDomain,
} from './stellar-toml';

const ISSUER = 'GABC';
const DOMAIN = 'issuer.example.com';
const PUBLIC = [{ address: '93.184.216.34', family: 4 }];
const toml = (code = 'USDC', issuer = ISSUER) => `[[CURRENCIES]]\ncode="${code}"\nissuer="${issuer}"\n`;

function textResponse(body: string, init: ResponseInit = {}) {
  return new Response(body, { status: 200, ...init });
}

function deps(over: Record<string, unknown> = {}) {
  return {
    loadHomeDomain: vi.fn().mockResolvedValue(DOMAIN),
    fetchImpl: vi.fn().mockResolvedValue(textResponse(toml())),
    resolve: vi.fn().mockResolvedValue(PUBLIC),
    ...over,
  } as never;
}

beforeEach(() => clearIssuerDomainCache());

describe('isAcceptableDomain', () => {
  it.each(['issuer.example.com', 'a-b.co', 'x.y.z.io'])('accepts %s', (d) => {
    expect(isAcceptableDomain(d)).toBe(true);
  });
  it.each([
    'localhost', '127.0.0.1', '10.0.0.1', '[::1]', 'intranet', 'host.local', 'svc.internal',
    'a.example.com:8080', 'a.example.com/path', 'user@a.example.com', '-bad.example.com', '',
  ])('rejects %s', (d) => {
    expect(isAcceptableDomain(d)).toBe(false);
  });
});

describe('isNonPublicAddress', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1'])(
    'flags %s',
    (a) => expect(isNonPublicAddress(a)).toBe(true),
  );
  it.each(['93.184.216.34', '8.8.8.8', '2606:2800:220:1:248:1893:25c8:1946'])('allows %s', (a) =>
    expect(isNonPublicAddress(a)).toBe(false),
  );
});

describe('lookupIssuerDomain', () => {
  it('returns the domain for a matching currency and issuer', async () => {
    const d = deps();
    await expect(lookupIssuerDomain('USDC', ISSUER, d)).resolves.toBe(DOMAIN);
    const [url, init] = (d as any).fetchImpl.mock.calls[0];
    expect(url).toBe(`https://${DOMAIN}/.well-known/stellar.toml`);
    expect(init.redirect).toBe('error');
  });

  it('returns null when the toml lists another issuer', async () => {
    const d = deps({ fetchImpl: vi.fn().mockResolvedValue(textResponse(toml('USDC', 'GOTHER'))) });
    await expect(lookupIssuerDomain('USDC', ISSUER, d)).resolves.toBeNull();
  });

  it('returns null without fetching when there is no home domain or it is unsafe', async () => {
    for (const home of [undefined, '', '127.0.0.1', 'localhost', 'a.com:81']) {
      clearIssuerDomainCache();
      const d = deps({ loadHomeDomain: vi.fn().mockResolvedValue(home) });
      await expect(lookupIssuerDomain('USDC', ISSUER, d)).resolves.toBeNull();
      expect((d as any).fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('does not fetch when the name resolves to a private address', async () => {
    const d = deps({ resolve: vi.fn().mockResolvedValue([{ address: '10.0.0.5', family: 4 }]) });
    await expect(lookupIssuerDomain('USDC', ISSUER, d)).resolves.toBeNull();
    expect((d as any).fetchImpl).not.toHaveBeenCalled();
  });

  it('does not fetch when any resolved address is private', async () => {
    const d = deps({
      resolve: vi.fn().mockResolvedValue([...PUBLIC, { address: '169.254.169.254', family: 4 }]),
    });
    await expect(lookupIssuerDomain('USDC', ISSUER, d)).resolves.toBeNull();
    expect((d as any).fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a toml larger than the limit, declared or streamed', async () => {
    const big = 'x'.repeat(TOML_MAX_BYTES + 10);
    await expect(
      lookupIssuerDomain('USDC', ISSUER, deps({ fetchImpl: vi.fn().mockResolvedValue(textResponse(big)) })),
    ).rejects.toThrow(/too large/);
    clearIssuerDomainCache();
    const declared = textResponse('small', { headers: { 'content-length': String(TOML_MAX_BYTES + 1) } });
    await expect(
      lookupIssuerDomain('USDC', ISSUER, deps({ fetchImpl: vi.fn().mockResolvedValue(declared) })),
    ).rejects.toThrow(/too large/);
  });

  it('throws on a non-OK response', async () => {
    const d = deps({ fetchImpl: vi.fn().mockResolvedValue(textResponse('', { status: 404 })) });
    await expect(lookupIssuerDomain('USDC', ISSUER, d)).rejects.toThrow(/404/);
  });

  it('propagates a redirect refusal', async () => {
    const d = deps({ fetchImpl: vi.fn().mockRejectedValue(new TypeError('redirect mode is set to error')) });
    await expect(lookupIssuerDomain('USDC', ISSUER, d)).rejects.toThrow();
  });

  it('caches results, including a no-match, until the ttl passes', async () => {
    let clock = 1_000;
    const d = deps({ now: () => clock });
    await lookupIssuerDomain('USDC', ISSUER, d);
    await lookupIssuerDomain('USDC', ISSUER, d);
    expect((d as any).fetchImpl).toHaveBeenCalledTimes(1);
    clock += 11 * 60 * 1000;
    (d as any).fetchImpl.mockResolvedValue(textResponse(toml()));
    await lookupIssuerDomain('USDC', ISSUER, d);
    expect((d as any).fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not cache a failure', async () => {
    const fetchImpl = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(textResponse(toml()));
    const d = deps({ fetchImpl });
    await expect(lookupIssuerDomain('USDC', ISSUER, d)).rejects.toThrow('down');
    await expect(lookupIssuerDomain('USDC', ISSUER, d)).resolves.toBe(DOMAIN);
  });
});
