import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  WebAuth,
} from '@stellar/stellar-sdk';

const client = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
// The Freighter adapter reads the current result-object API, so the mock
// answers in that shape (error wrapper plus signerAddress).
const wallet = vi.hoisted(() => ({
  isConnected: vi.fn(),
  getAddress: vi.fn(),
  getNetworkDetails: vi.fn(),
  requestAccess: vi.fn(),
  signTransaction: vi.fn(),
  signAuthEntry: vi.fn(),
  WatchWalletChanges: class {
    watch() {}
    stop() {}
  },
}));

vi.mock('axios', () => ({ default: { create: () => client } }));
vi.mock('@stellar/freighter-api', () => wallet);

import {
  clearSellerSession,
  getSellerToken,
  isSellerSessionError,
  readSellerSession,
  saveSellerSession,
  signInSeller,
  useSellerSession,
} from '../seller-session';

const server = Keypair.random();
const seller = Keypair.random();
const nowSeconds = () => Math.floor(Date.now() / 1000);

function challengeFor(account: string) {
  return WebAuth.buildChallengeTx(server, account, 'quittance.test', 120, Networks.TESTNET, 'quittance.test');
}

beforeEach(() => {
  sessionStorage.clear();
  vi.clearAllMocks();
  wallet.isConnected.mockResolvedValue({ isConnected: true });
  wallet.getAddress.mockResolvedValue({ address: seller.publicKey() });
  wallet.getNetworkDetails.mockResolvedValue({ networkPassphrase: Networks.TESTNET });
  wallet.signTransaction.mockImplementation(async (xdr: string) => {
    const transaction = TransactionBuilder.fromXDR(xdr, Networks.TESTNET);
    transaction.sign(seller);
    return { signedTxXdr: transaction.toXDR(), signerAddress: seller.publicKey() };
  });
});

afterEach(() => {
  sessionStorage.clear();
});

describe('signInSeller', () => {
  it('signs the challenge with the wallet and keeps the returned session', async () => {
    const expiresAt = nowSeconds() + 900;
    client.get.mockResolvedValue({
      data: { transaction: challengeFor(seller.publicKey()), network_passphrase: Networks.TESTNET },
    });
    client.post.mockResolvedValue({ data: { token: 'session-token', expiresAt } });

    await signInSeller(seller.publicKey());

    expect(client.get).toHaveBeenCalledWith('/auth/challenge', { params: { account: seller.publicKey() } });
    expect(wallet.signTransaction).toHaveBeenCalledWith(expect.any(String), {
      networkPassphrase: Networks.TESTNET,
      address: seller.publicKey(),
    });
    const [path, body] = client.post.mock.calls[0];
    expect(path).toBe('/auth/token');
    const signed = TransactionBuilder.fromXDR(body.transaction, Networks.TESTNET);
    expect(signed.signatures).toHaveLength(2);
    expect(readSellerSession(seller.publicKey())).toEqual({
      account: seller.publicKey(),
      token: 'session-token',
      expiresAt,
    });
    expect(getSellerToken()).toBe('session-token');
  });

  it('refuses to sign anything that is not a sign-in challenge', async () => {
    const payment = new TransactionBuilder(new Account(seller.publicKey(), '41'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.payment({ destination: server.publicKey(), asset: Asset.native(), amount: '1' }))
      .setTimeout(60)
      .build();
    client.get.mockResolvedValue({
      data: { transaction: payment.toXDR(), network_passphrase: Networks.TESTNET },
    });

    await expect(signInSeller(seller.publicKey())).rejects.toThrow(/challenge/);
    expect(wallet.signTransaction).not.toHaveBeenCalled();
    expect(readSellerSession()).toBeNull();
  });

  it('refuses a challenge for another network', async () => {
    client.get.mockResolvedValue({
      data: { transaction: challengeFor(seller.publicKey()), network_passphrase: Networks.PUBLIC },
    });

    await expect(signInSeller(seller.publicKey())).rejects.toThrow(/network/);
    expect(wallet.signTransaction).not.toHaveBeenCalled();
  });
});

describe('stored session', () => {
  it('ignores an expired session and one for another account', () => {
    saveSellerSession({ account: seller.publicKey(), token: 'old', expiresAt: nowSeconds() - 1 });
    expect(readSellerSession()).toBeNull();
    expect(getSellerToken()).toBeNull();

    saveSellerSession({ account: seller.publicKey(), token: 'live', expiresAt: nowSeconds() + 600 });
    expect(readSellerSession(server.publicKey())).toBeNull();
    expect(readSellerSession(seller.publicKey())?.token).toBe('live');

    clearSellerSession();
    expect(readSellerSession()).toBeNull();
  });

  it('recognises the session errors of seller routes', () => {
    expect(isSellerSessionError({ response: { status: 401, data: { code: 'SESSION_REQUIRED' } } })).toBe(true);
    expect(isSellerSessionError({ response: { status: 401, data: { code: 'EXPIRED_SESSION' } } })).toBe(true);
    expect(isSellerSessionError({ response: { status: 401, data: { code: 'SESSION_REVOKED' } } })).toBe(true);
    expect(isSellerSessionError({ response: { status: 401, data: { code: 'INVALID_CHALLENGE' } } })).toBe(false);
    expect(isSellerSessionError({ response: { status: 404, data: { code: 'INVOICE_NOT_FOUND' } } })).toBe(false);
    expect(isSellerSessionError(new Error('offline'))).toBe(false);
  });
});

describe('useSellerSession', () => {
  it('reports the session of the connected wallet and drops it for another wallet', () => {
    saveSellerSession({ account: seller.publicKey(), token: 'live', expiresAt: nowSeconds() + 600 });

    const { result, rerender } = renderHook(({ account }) => useSellerSession(account), {
      initialProps: { account: seller.publicKey() as string | null },
    });
    expect(result.current.signedIn).toBe(true);
    expect(result.current.session?.token).toBe('live');

    rerender({ account: server.publicKey() });
    expect(result.current.signedIn).toBe(false);
    expect(readSellerSession()).toBeNull();
  });

  it('turns signed out when the session is cleared', () => {
    saveSellerSession({ account: seller.publicKey(), token: 'live', expiresAt: nowSeconds() + 600 });
    const { result } = renderHook(() => useSellerSession(seller.publicKey()));
    expect(result.current.signedIn).toBe(true);

    act(() => clearSellerSession());
    expect(result.current.signedIn).toBe(false);
  });
});
