import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';

const watcher = vi.hoisted(() => ({
  callback: null as null | ((change: { address?: string | null; error?: unknown }) => void),
  stopped: false,
}));

const freighter = vi.hoisted(() => ({
  requestAccess: vi.fn(),
  isConnected: vi.fn(),
  getAddress: vi.fn(),
  getNetworkDetails: vi.fn(),
  signTransaction: vi.fn(),
  signAuthEntry: vi.fn(),
  WatchWalletChanges: class {
    watch(callback: (change: { address?: string | null; error?: unknown }) => void) {
      watcher.callback = callback;
    }
    stop() {
      watcher.stopped = true;
    }
  },
}));

vi.mock('@stellar/freighter-api', () => freighter);

import { freighterAdapter } from '../wallet/freighter-adapter';
import { InMemoryWalletAdapter } from '../wallet/test-adapter';
import { normalizeWalletError, WalletAdapterError, type WalletAdapter } from '../wallet/types';
import { validateSignedEnvelopeSource } from '../wallet/validate-signed-envelope';

const payer = Keypair.random();
const other = Keypair.random();
const passphrase = Networks.TESTNET;

function paymentXdr(source = payer.publicKey(), destination = other.publicKey()): string {
  return new TransactionBuilder(new Account(source, '41'), {
    fee: '100',
    networkPassphrase: passphrase,
  })
    .addOperation(
      Operation.payment({ destination, asset: Asset.native(), amount: '1' }),
    )
    .setTimeout(60)
    .build()
    .toXDR();
}

/**
 * Behaviour every wallet adapter must share. The point of #1246 is that the
 * app only talks to this interface, so a new wallet is correct when it passes
 * the same suite.
 */
function sharedSuite(name: string, makeAdapter: () => WalletAdapter) {
  describe(`${name} adapter behaviour`, () => {
    let adapter: WalletAdapter;

    beforeEach(() => {
      adapter = makeAdapter();
    });

    it('reports the connected account after connect', async () => {
      await expect(adapter.connect()).resolves.toBe(payer.publicKey());
      await expect(adapter.getAddress()).resolves.toBe(payer.publicKey());
    });

    it('reports the network passphrase the wallet uses', async () => {
      await expect(adapter.getNetwork()).resolves.toBe(passphrase);
    });

    it('signs a transaction for the requested account', async () => {
      const signed = await adapter.signTransaction(paymentXdr(), {
        networkPassphrase: passphrase,
        address: payer.publicKey(),
      });
      const transaction = TransactionBuilder.fromXDR(signed, passphrase);
      expect(transaction.signatures).toHaveLength(1);
      expect(() =>
        payer.verify(
          transaction.hash(),
          transaction.signatures[0].signature(),
        ),
      ).not.toThrow();
    });

    it('refuses to sign with a different address', async () => {
      await expect(
        adapter.signTransaction(paymentXdr(), {
          networkPassphrase: passphrase,
          address: other.publicKey(),
        }),
      ).rejects.toBeInstanceOf(WalletAdapterError);
    });
  });
}

sharedSuite('in-memory test', () => new InMemoryWalletAdapter(payer, passphrase));

describe('in-memory test adapter', () => {
  it('notifies listeners on connect and stops after unsubscribe', async () => {
    const adapter = new InMemoryWalletAdapter(payer, passphrase);
    const listener = vi.fn();
    const unsubscribe = adapter.onChange(listener);

    await adapter.connect();
    expect(listener).toHaveBeenCalledWith(payer.publicKey());

    unsubscribe();
    await adapter.connect();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

sharedSuite('Freighter', () => {
  freighter.requestAccess.mockResolvedValue({ address: payer.publicKey() });
  freighter.isConnected.mockResolvedValue({ isConnected: true });
  freighter.getAddress.mockResolvedValue({ address: payer.publicKey() });
  freighter.getNetworkDetails.mockResolvedValue({ networkPassphrase: passphrase });
  freighter.signTransaction.mockImplementation(async (xdr: string) => {
    const transaction = TransactionBuilder.fromXDR(xdr, passphrase);
    transaction.sign(payer);
    return { signedTxXdr: transaction.toXDR(), signerAddress: payer.publicKey() };
  });
  return freighterAdapter;
});

describe('Freighter adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    watcher.callback = null;
    watcher.stopped = false;
    freighter.requestAccess.mockResolvedValue({ address: payer.publicKey() });
    freighter.isConnected.mockResolvedValue({ isConnected: true });
    freighter.getAddress.mockResolvedValue({ address: payer.publicKey() });
    freighter.getNetworkDetails.mockResolvedValue({ networkPassphrase: passphrase });
    freighter.signTransaction.mockImplementation(async (xdr: string) => {
      const transaction = TransactionBuilder.fromXDR(xdr, passphrase);
      transaction.sign(payer);
      return { signedTxXdr: transaction.toXDR(), signerAddress: payer.publicKey() };
    });
  });

  afterEach(() => {
    delete (window as Window & { freighter?: unknown }).freighter;
  });

  it('is available only when the extension is present', async () => {
    await expect(freighterAdapter.isAvailable()).resolves.toBe(false);
    (window as Window & { freighter?: unknown }).freighter = {};
    await expect(freighterAdapter.isAvailable()).resolves.toBe(true);
  });

  it('returns null when the wallet is not connected', async () => {
    freighter.isConnected.mockResolvedValue({ isConnected: false });
    await expect(freighterAdapter.getAddress()).resolves.toBeNull();
    expect(freighter.getAddress).not.toHaveBeenCalled();
  });

  it('maps a wallet error to a typed adapter error', async () => {
    freighter.requestAccess.mockResolvedValue({
      error: { message: 'User rejected the request' },
    });
    await expect(freighterAdapter.connect()).rejects.toMatchObject({
      name: 'UserRejected',
    });
  });

  it('rejects a signature made with a different account', async () => {
    freighter.signTransaction.mockImplementation(async (xdr: string) => {
      const transaction = TransactionBuilder.fromXDR(xdr, passphrase);
      transaction.sign(other);
      return { signedTxXdr: transaction.toXDR(), signerAddress: other.publicKey() };
    });
    await expect(
      freighterAdapter.signTransaction(paymentXdr(), {
        networkPassphrase: passphrase,
        address: payer.publicKey(),
      }),
    ).rejects.toMatchObject({ name: 'Unsupported' });
  });

  it('passes a sign-in challenge it signed even when the server is the source', async () => {
    // The SEP-10 challenge is sourced by the server and only signed by the
    // wallet, so a source check would reject it; a signature check passes.
    const challenge = paymentXdr(other.publicKey());
    const transaction = TransactionBuilder.fromXDR(challenge, passphrase);
    transaction.sign(payer);
    expect(() =>
      validateSignedEnvelopeSource(transaction.toXDR(), payer.publicKey(), passphrase),
    ).not.toThrow();
  });

  it('forwards wallet changes and stops watching on unsubscribe', () => {
    const listener = vi.fn();
    const unsubscribe = freighterAdapter.onChange(listener);

    watcher.callback?.({ address: payer.publicKey() });
    expect(listener).toHaveBeenCalledWith(payer.publicKey());

    watcher.callback?.({ error: new Error('locked') });
    expect(listener).toHaveBeenLastCalledWith(null);

    unsubscribe();
    expect(watcher.stopped).toBe(true);
  });
});

describe('normalizeWalletError', () => {
  it.each([
    ['User rejected the request', 'UserRejected'],
    ['Freighter is not installed', 'NotInstalled'],
    ['The wallet is locked', 'Locked'],
    ['Wrong network', 'WrongNetwork'],
    ['Something else happened', 'Unsupported'],
  ])('maps %s to %s', (message, name) => {
    expect(normalizeWalletError(new Error(message)).name).toBe(name);
  });

  it('keeps an adapter error unchanged', () => {
    const error = new WalletAdapterError('Locked', 'The wallet is locked');
    expect(normalizeWalletError(error)).toBe(error);
  });
});
