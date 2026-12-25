import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { Account, Keypair, MuxedAccount } from '@stellar/stellar-sdk';
import { sellerHeaders } from './seller-session-fixture';

const { default: app } = await import('../src/server-mvp');
const { server: horizon } = await import('../src/config/stellar');
const { EMPTY_SELLER_PROFILE } = await import('../src/utils/seller-profile');
const { clearSellerProfiles } = await import('../src/storage/seller-profile-storage');

let server: Server;
let base: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.restoreAllMocks();
});

beforeEach(() => {
  clearSellerProfiles();
});

async function call(path: string, method = 'GET', body?: unknown, account?: string) {
  const result = await fetch(base + path, {
    method,
    headers: sellerHeaders(account, true),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: result.status, body: (await result.json()) as any };
}

describe('Seller profile API', () => {
  it('requires a seller session', async () => {
    expect((await call('/seller/profile')).status).toBe(401);
    expect((await call('/seller/profile', 'PUT', EMPTY_SELLER_PROFILE)).status).toBe(401);
  });

  it('keeps each seller profile private to its session', async () => {
    const a = Keypair.random().publicKey();
    const b = Keypair.random().publicKey();
    const aProfile = { ...EMPTY_SELLER_PROFILE, displayName: 'Seller A', contactEmail: 'private@example.test' };

    expect((await call('/seller/profile', 'PUT', aProfile, a)).status).toBe(200);

    const other = await call('/seller/profile', 'GET', undefined, b);
    expect(other.status).toBe(200);
    expect(other.body.data.hasProfile).toBe(false);
    expect(other.body.data.profile.contactEmail).toBeNull();

    const own = await call('/seller/profile', 'GET', undefined, a);
    expect(own.body.data.hasProfile).toBe(true);
    expect(own.body.data.profile.contactEmail).toBe('private@example.test');
  });

  it('rejects an invalid profile and a muxed address of another account', async () => {
    const wallet = Keypair.random().publicKey();
    expect((await call('/seller/profile', 'PUT', { ...EMPTY_SELLER_PROFILE, defaultExpiryDays: 0 }, wallet)).status).toBe(400);

    const otherMuxed = new MuxedAccount(new Account(Keypair.random().publicKey(), '0'), '1').accountId();
    const mismatch = await call('/seller/profile', 'PUT', { ...EMPTY_SELLER_PROFILE, preferredMuxedAddress: otherMuxed }, wallet);
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.code).toBe('MUXED_ADDRESS_MISMATCH');
  });

  it('uses profile defaults and accepted assets without altering existing invoices', async () => {
    const wallet = Keypair.random().publicKey();
    const settings = {
      ...EMPTY_SELLER_PROFILE,
      displayName: 'Original name',
      contactEmail: 'private@example.test',
      defaultExpiryDays: 10,
      acceptedAssets: [{ code: 'XLM' }],
    };
    expect((await call('/seller/profile', 'PUT', settings, wallet)).status).toBe(200);

    const now = Date.now();
    const invoice = await call('/invoices', 'POST', { sellerPublicKey: wallet, amount: 3 }, wallet);
    expect(invoice.status).toBe(201);
    expect(invoice.body.data.invoice.sellerName).toBe('Original name');
    expect(Date.parse(invoice.body.data.invoice.expiresAt) - now).toBeGreaterThan(9 * 86_400_000);

    const refused = await call(
      '/invoices',
      'POST',
      { sellerPublicKey: wallet, amount: 3, assetCode: 'USDC', assetIssuer: Keypair.random().publicKey() },
      wallet,
    );
    expect(refused.status).toBe(400);

    expect((await call('/seller/profile', 'PUT', { ...settings, displayName: 'New name' }, wallet)).status).toBe(200);
    const publicInvoice = await call(`/invoices/${invoice.body.data.invoice.id}`);
    expect(publicInvoice.body.data.sellerName).toBe('Original name');
    expect(publicInvoice.body.data.sellerEmail).toBeUndefined();
  });

  it('distinguishes issuers with the same code and reports trustline status', async () => {
    const wallet = Keypair.random().publicKey();
    const a = Keypair.random().publicKey();
    const b = Keypair.random().publicKey();
    const account = {
      balances: [{ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: a, is_authorized: true }],
    };
    const spy = vi.spyOn(horizon, 'loadAccount').mockImplementation(async (value) => {
      expect([wallet, a, b]).toContain(value);
      return account as Awaited<ReturnType<typeof horizon.loadAccount>>;
    });
    const assets = [
      { code: 'USDC', issuer: a },
      { code: 'USDC', issuer: b },
    ];
    const result = await call(
      '/seller/profile',
      'PUT',
      { ...EMPTY_SELLER_PROFILE, defaultAsset: assets[0], acceptedAssets: assets },
      wallet,
    );
    spy.mockRestore();
    expect(result.status).toBe(200);
    expect(result.body.data.assets).toEqual([
      { ...assets[0], hasTrustline: true },
      { ...assets[1], hasTrustline: false },
    ]);
  });
});
