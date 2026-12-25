import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildStellarToml, loadAssetIssuerDomain } from './stellarToml';

const issuer = 'GABC';

describe('loadAssetIssuerDomain', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, data: { domain: 'issuer.example' } }),
      })
    );
  });

  it('asks the API, never the issuer domain', async () => {
    await expect(loadAssetIssuerDomain('USDC', issuer)).resolves.toBe('issuer.example');
    const url = String(vi.mocked(fetch).mock.calls[0][0]);
    expect(url).toContain('/assets/issuer-domain?');
    expect(url).toContain('code=USDC');
    expect(url).toContain(`issuer=${issuer}`);
    expect(url).not.toContain('stellar.toml');
  });

  it('returns null when the API reports no verified domain', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { domain: null } }),
    } as Response);
    await expect(loadAssetIssuerDomain('USDC', issuer)).resolves.toBeNull();
  });

  it('throws when the API call fails', async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: false, status: 502 } as Response);
    await expect(loadAssetIssuerDomain('USDC', issuer)).rejects.toThrow('502');
  });

  it('skips native XLM and missing issuers without any request', async () => {
    await expect(loadAssetIssuerDomain('XLM', '')).resolves.toBeNull();
    await expect(loadAssetIssuerDomain('USDC', '')).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('buildStellarToml', () => {
  it('publishes the network passphrase and URI_REQUEST_SIGNING_KEY', () => {
    const key = 'GD7ACHBPHSC5OJMJZZBXA7Z5IAUFTH6E6XVLNBPASDQYJ7LO5UIYBDQW';
    const toml = buildStellarToml({ network: 'TESTNET', sep7SigningKey: key });
    expect(toml).toContain('NETWORK_PASSPHRASE="Test SDF Network ; September 2015"');
    expect(toml).toContain(`URI_REQUEST_SIGNING_KEY="${key}"`);
  });

  it('omits URI_REQUEST_SIGNING_KEY when configured without a key', () => {
    const toml = buildStellarToml({ network: 'PUBLIC' });
    expect(toml).toContain('NETWORK_PASSPHRASE="Public Global Stellar Network ; September 2015"');
    expect(toml).not.toContain('URI_REQUEST_SIGNING_KEY');
  });
});
