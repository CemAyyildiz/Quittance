import { describe, it, expect, afterEach } from 'vitest';
import {
  isBlockedIp,
  parseLooseIpv4,
  setWebhookResolverForTests,
  validateWebhookUrl,
} from '../webhook-url-guard';

const publicResolver = async () => ['93.184.216.34'];

afterEach(() => {
  setWebhookResolverForTests(null);
});

describe('webhook URL guard', () => {
  it('requires https outside development', async () => {
    const rejected = await validateWebhookUrl('http://example.com/hook', {
      allowInsecureHttp: false,
      resolver: publicResolver,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.code).toBe('insecure_scheme');

    const allowed = await validateWebhookUrl('http://example.com/hook', {
      allowInsecureHttp: true,
      resolver: publicResolver,
    });
    expect(allowed.ok).toBe(true);
  });

  it('accepts https public hosts and pins the resolved IP', async () => {
    const result = await validateWebhookUrl('https://hooks.example.com/v1/invoices', {
      resolver: async () => ['93.184.216.34', '93.184.216.35'],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pinnedIp).toBe('93.184.216.34');
      expect(result.addresses).toEqual(['93.184.216.34', '93.184.216.35']);
      expect(result.port).toBe(443);
      expect(result.url).toBe('https://hooks.example.com/v1/invoices');
    }
  });

  it('accepts public literal IPv4 and IPv6 addresses without DNS', async () => {
    const v4 = await validateWebhookUrl('https://93.184.216.34/hook');
    expect(v4.ok).toBe(true);
    if (v4.ok) expect(v4.pinnedIp).toBe('93.184.216.34');

    const v6 = await validateWebhookUrl('https://[2001:4860:4860::8888]/hook');
    expect(v6.ok).toBe(true);
    if (v6.ok) expect(v6.pinnedIp).toBe('2001:4860:4860::8888');
  });

  it.each([
    ['loopback', 'https://127.0.0.1/hook'],
    ['loopback short form', 'https://127.1/hook'],
    ['decimal loopback', 'https://2130706433/hook'],
    ['octal loopback', 'https://0177.0.0.1/hook'],
    ['hex loopback', 'https://0x7f000001/hook'],
    ['private 10/8', 'https://10.0.0.5/hook'],
    ['private 172.16/12', 'https://172.16.4.2/hook'],
    ['private 192.168/16', 'https://192.168.1.10/hook'],
    ['link-local', 'https://169.254.10.20/hook'],
    ['cloud metadata', 'https://169.254.169.254/latest/meta-data'],
    ['CGNAT metadata', 'https://100.100.100.200/latest/meta-data'],
    ['0.0.0.0', 'https://0.0.0.0/hook'],
    ['multicast', 'https://224.0.0.1/hook'],
    ['reserved 240/4', 'https://240.0.0.1/hook'],
    ['documentation range', 'https://192.0.2.10/hook'],
    ['IPv6 loopback', 'https://[::1]/hook'],
    ['IPv6 unspecified', 'https://[::]/hook'],
    ['IPv6 mapped IPv4 loopback', 'https://[::ffff:127.0.0.1]/hook'],
    ['IPv6 mapped hex loopback', 'https://[::ffff:7f00:1]/hook'],
    ['IPv6 ULA metadata', 'https://[fd00:ec2::254]/latest/meta-data'],
    ['IPv6 link-local', 'https://[fe80::1]/hook'],
    ['IPv6 multicast', 'https://[ff02::1]/hook'],
    ['IPv6 NAT64 loopback', 'https://[64:ff9b::7f00:1]/hook'],
    ['IPv6 documentation', 'https://[2001:db8::1]/hook'],
  ])('blocks %s destinations', async (_label, url) => {
    const result = await validateWebhookUrl(url, { resolver: publicResolver });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(['blocked_address', 'blocked_host']).toContain(result.code);
    }
  });

  it('blocks localhost and internal hostnames even when DNS resolves publicly', async () => {
    for (const url of [
      'https://localhost/hook',
      'https://foo.localhost/hook',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://printer.local/hook',
    ]) {
      const result = await validateWebhookUrl(url, { resolver: publicResolver });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('blocked_host');
    }
  });

  it('blocks a hostname that resolves to a private or link-local address', async () => {
    for (const address of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '::1', '::ffff:10.0.0.1']) {
      const result = await validateWebhookUrl('https://rebind.example.com/hook', {
        resolver: async () => [address],
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('blocked_address');
    }
  });

  it('rejects when any resolved address is blocked (DNS rotation)', async () => {
    const result = await validateWebhookUrl('https://mixed.example.com/hook', {
      resolver: async () => ['93.184.216.34', '192.168.0.10'],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('blocked_address');
  });

  it('blocks the API self URL and credentials in URLs', async () => {
    const selfResult = await validateWebhookUrl('https://api.quittance.example/api/webhooks', {
      resolver: publicResolver,
      selfUrls: ['https://api.quittance.example'],
    });
    expect(selfResult.ok).toBe(false);
    if (!selfResult.ok) expect(selfResult.code).toBe('self_target');

    const creds = await validateWebhookUrl('https://user:pass@example.com/hook', {
      resolver: publicResolver,
    });
    expect(creds.ok).toBe(false);
    if (!creds.ok) expect(creds.code).toBe('credentials_not_allowed');

    const otherPort = await validateWebhookUrl('https://api.quittance.example:8443/hook', {
      resolver: publicResolver,
      selfUrls: ['https://api.quittance.example'],
    });
    expect(otherPort.ok).toBe(true);
  });

  it('rejects non-http(s) schemes, malformed URLs and DNS failures', async () => {
    const ftp = await validateWebhookUrl('ftp://example.com/hook', { resolver: publicResolver });
    expect(ftp.ok).toBe(false);
    if (!ftp.ok) expect(ftp.code).toBe('insecure_scheme');

    const malformed = await validateWebhookUrl('not a url', { resolver: publicResolver });
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.code).toBe('invalid_url');

    const dns = await validateWebhookUrl('https://missing.example.com/hook', {
      resolver: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    expect(dns.ok).toBe(false);
    if (!dns.ok) expect(dns.code).toBe('dns_failure');
  });

  it('parses loose IPv4 forms and classifies addresses', () => {
    expect(parseLooseIpv4('2130706433')).toBe('127.0.0.1');
    expect(parseLooseIpv4('0177.0.0.1')).toBe('127.0.0.1');
    expect(parseLooseIpv4('0x7f.0x0.0x0.0x1')).toBe('127.0.0.1');
    expect(parseLooseIpv4('127.1')).toBe('127.0.0.1');
    expect(parseLooseIpv4('10.0.0.1')).toBe('10.0.0.1');
    expect(parseLooseIpv4('example.com')).toBeNull();

    expect(isBlockedIp('169.254.169.254')).toBe(true);
    expect(isBlockedIp('::ffff:192.168.1.1')).toBe(true);
    expect(isBlockedIp('93.184.216.34')).toBe(false);
    expect(isBlockedIp('2606:4700:4700::1111')).toBe(false);
  });
});
