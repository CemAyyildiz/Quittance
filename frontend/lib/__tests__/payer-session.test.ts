import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Keypair, Networks, TransactionBuilder, WebAuth } from '@stellar/stellar-sdk';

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

import { clearPayerSession, getPayerToken, isPayerSessionError, readPayerSession, signInPayer } from '../payer-session';
import { getSellerToken } from '../seller-session';

const server = Keypair.random();
const payer = Keypair.random();
const nowSeconds = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  sessionStorage.clear();
  vi.clearAllMocks();
  wallet.isConnected.mockResolvedValue({ isConnected: true });
  wallet.getAddress.mockResolvedValue({ address: payer.publicKey() });
  wallet.getNetworkDetails.mockResolvedValue({ networkPassphrase: Networks.TESTNET });
  wallet.signTransaction.mockImplementation(async (xdr: string) => {
    const transaction = TransactionBuilder.fromXDR(xdr, Networks.TESTNET);
    transaction.sign(payer);
    return { signedTxXdr: transaction.toXDR(), signerAddress: payer.publicKey() };
  });
  client.get.mockResolvedValue({
    data: {
      transaction: WebAuth.buildChallengeTx(server, payer.publicKey(), 'quittance.test', 120, Networks.TESTNET, 'quittance.test'),
      network_passphrase: Networks.TESTNET,
    },
  });
});

afterEach(() => {
  sessionStorage.clear();
});

describe('signInPayer', () => {
  it('exchanges the signed challenge for a payer token kept apart from the seller session', async () => {
    const expiresAt = nowSeconds() + 900;
    client.post.mockResolvedValue({ data: { token: 'payer-token', expiresAt } });

    await signInPayer(payer.publicKey());

    expect(client.post).toHaveBeenCalledWith('/auth/payer-token', { transaction: expect.any(String) });
    expect(readPayerSession(payer.publicKey())).toEqual({ account: payer.publicKey(), token: 'payer-token', expiresAt });
    expect(getPayerToken()).toBe('payer-token');
    expect(getSellerToken()).toBeNull();
  });

  it('reuses a live token for the same account and ignores it for another', async () => {
    client.post.mockResolvedValue({ data: { token: 'payer-token', expiresAt: nowSeconds() + 900 } });
    await signInPayer(payer.publicKey());
    await signInPayer(payer.publicKey());
    expect(client.post).toHaveBeenCalledTimes(1);
    expect(readPayerSession(Keypair.random().publicKey())).toBeNull();
  });

  it('drops an expired token and clears on request', () => {
    sessionStorage.setItem('quittance:payer-session', JSON.stringify({ account: payer.publicKey(), token: 'old', expiresAt: nowSeconds() - 1 }));
    expect(getPayerToken()).toBeNull();
    sessionStorage.setItem('quittance:payer-session', JSON.stringify({ account: payer.publicKey(), token: 'live', expiresAt: nowSeconds() + 900 }));
    clearPayerSession();
    expect(getPayerToken()).toBeNull();
  });

  it('recognises a rejected payer token', () => {
    expect(isPayerSessionError({ response: { status: 401, data: { code: 'INVALID_SESSION' } } })).toBe(true);
    expect(isPayerSessionError({ response: { status: 404, data: { code: 'RECEIPT_NOT_FOUND' } } })).toBe(false);
  });
});
