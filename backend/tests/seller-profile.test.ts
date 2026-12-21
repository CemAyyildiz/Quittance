import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { FeeBumpTransaction, Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import app from '../src/server-mvp';
import { NETWORK_PASSPHRASE, server as horizon } from '../src/config/stellar';
import { EMPTY_SELLER_PROFILE } from '../src/utils/seller-profile';

let server: Server;
let base: string;

beforeAll(async () => {
  vi.stubEnv('SELLER_PROFILE_AUTH_SEED', Keypair.random().secret());
  vi.stubEnv('SELLER_PROFILE_AUTH_DOMAIN', 'settings.example.test');
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
});
afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function call(path: string, method = 'GET', body?: unknown, token?: string) {
  const result = await fetch(base + path, {
    method, headers: {
      'content-type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: result.status, body: await result.json() as any };
}

async function login(account = Keypair.random()) {
  const challenge = await call('/seller/challenge', 'POST', { wallet: account.publicKey() });
  expect(challenge.status).toBe(200);
  const transaction = TransactionBuilder.fromXDR(challenge.body.challenge, NETWORK_PASSPHRASE);
  if (transaction instanceof FeeBumpTransaction) throw new Error('Unexpected fee bump');
  transaction.sign(account);
  const signed = transaction.toXDR();
  const session = await call('/seller/session', 'POST', { signed });
  expect(session.status).toBe(200);
  return { token: session.body.token as string, signed, wallet: account.publicKey() };
}

describe('Seller profile API', () => {
  it('isolates profile settings behind a single-use wallet-auth challenge', async () => {
    const a = await login();
    const b = await login();
    expect((await call('/seller/session', 'POST', { signed: a.signed })).status).toBe(401);
    expect((await call('/seller/profile')).status).toBe(401);
    const aProfile = { ...EMPTY_SELLER_PROFILE, displayName: 'Seller A', contactEmail: 'private@example.test' };
    expect((await call('/seller/profile', 'PUT', aProfile, a.token)).status).toBe(200);
    expect((await call('/seller/profile', 'GET', undefined, b.token)).body.profile.contactEmail).toBeNull();
    expect((await call('/seller/profile', 'GET', undefined, a.token)).body.profile.contactEmail).toBe('private@example.test');
  });

  it('uses profile defaults and accepted assets without altering existing invoices', async () => {
    const { token, wallet } = await login();
    const settings = { ...EMPTY_SELLER_PROFILE, displayName: 'Original name',
      contactEmail: 'private@example.test', defaultExpiryDays: 10, acceptedAssets: [{ code: 'XLM' }] };
    const saved = await call('/seller/profile', 'PUT', settings, token);
    expect(saved.status).toBe(200);
    const now = Date.now();
    const invoice = await call('/invoices', 'POST', { sellerPublicKey: wallet, amount: 3 });
    expect(invoice.status).toBe(201);
    expect(invoice.body.data.invoice.sellerName).toBe('Original name');
    expect(Date.parse(invoice.body.data.invoice.expiresAt) - now).toBeGreaterThan(9 * 86_400_000);
    expect((await call('/invoices', 'POST', {
      sellerPublicKey: wallet, amount: 3, assetCode: 'USDC', assetIssuer: Keypair.random().publicKey(),
    })).status).toBe(400);

    expect((await call('/seller/profile', 'PUT', { ...settings, displayName: 'New name' }, token)).status).toBe(200);
    const publicInvoice = await call(`/invoices/${invoice.body.data.invoice.id}`);
    expect(publicInvoice.body.data.sellerName).toBe('Original name');
    expect(publicInvoice.body.data.sellerEmail).toBeUndefined();
  });

  it('distinguishes issuers with the same code and checks trustline status on the configured network', async () => {
    const { token, wallet } = await login();
    const a = Keypair.random().publicKey();
    const b = Keypair.random().publicKey();
    const account = { balances: [{ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: a, is_authorized: true }] };
    vi.spyOn(horizon, 'loadAccount').mockImplementation(async value => {
      expect([wallet, a, b]).toContain(value);
      return account as Awaited<ReturnType<typeof horizon.loadAccount>>;
    });
    const assets = [{ code: 'USDC', issuer: a }, { code: 'USDC', issuer: b }];
    const result = await call('/seller/profile', 'PUT', {
      ...EMPTY_SELLER_PROFILE, defaultAsset: assets[0], acceptedAssets: assets,
    }, token);
    expect(result.status).toBe(200);
    expect(result.body.assets).toEqual([
      { ...assets[0], hasTrustline: true }, { ...assets[1], hasTrustline: false },
    ]);
  });
});
