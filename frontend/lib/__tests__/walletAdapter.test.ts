import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as StellarSdk from '@stellar/stellar-sdk';

const freighter = vi.hoisted(() => ({
  getAddress: vi.fn(),
  getNetworkDetails: vi.fn(),
  isConnected: vi.fn(),
  requestAccess: vi.fn(),
  signTransaction: vi.fn(),
  signAuthEntry: vi.fn(),
  WatchWalletChanges: class {
    watch() {}
    stop() {}
  },
}));

vi.mock('@stellar/freighter-api', () => freighter);

import { freighterAdapter } from '../wallet/freighter-adapter';
import { InMemoryWalletAdapter } from '../wallet/test-adapter';

const PASS_PHRASE = StellarSdk.Networks.TESTNET;

function buildEnvelope(keypair: StellarSdk.Keypair): string {
  const account = new StellarSdk.Account(keypair.publicKey(), '1');
  return new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: PASS_PHRASE,
  })
    .addOperation(StellarSdk.Operation.payment({
      destination: StellarSdk.Keypair.random().publicKey(),
      asset: StellarSdk.Asset.native(),
      amount: '1',
    }))
    .addMemo(StellarSdk.Memo.text('wallet-test'))
    .setTimeout(60)
    .build()
    .toXDR();
}

describe.each([
  ['in-memory', (keypair: StellarSdk.Keypair) => new InMemoryWalletAdapter(keypair, PASS_PHRASE)],
  ['Freighter', (keypair: StellarSdk.Keypair) => freighterAdapter],
])('%s wallet adapter', (_name, createAdapter) => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('connects and signs a transaction for the requested account', async () => {
    const keypair = StellarSdk.Keypair.random();
    const adapter = createAdapter(keypair);
    const xdr = buildEnvelope(keypair);
    const expected = StellarSdk.TransactionBuilder.fromXDR(xdr, PASS_PHRASE);
    expected.sign(keypair);
    const signedTxXdr = expected.toXDR();

    if (adapter === freighterAdapter) {
      freighter.isConnected.mockResolvedValue({ isConnected: true });
      freighter.getAddress.mockResolvedValue({ address: keypair.publicKey() });
      freighter.requestAccess.mockResolvedValue({ address: keypair.publicKey() });
      freighter.signTransaction.mockResolvedValue({
        signedTxXdr,
        signerAddress: keypair.publicKey(),
      });
    }

    await expect(adapter.connect()).resolves.toBe(keypair.publicKey());
    await expect(adapter.signTransaction(xdr, {
      networkPassphrase: PASS_PHRASE,
      address: keypair.publicKey(),
    })).resolves.toBe(signedTxXdr);
  });

  it('rejects a signature attributed to a different account', async () => {
    const keypair = StellarSdk.Keypair.random();
    const other = StellarSdk.Keypair.random();
    const adapter = createAdapter(keypair);
    const xdr = buildEnvelope(keypair);
    const transaction = StellarSdk.TransactionBuilder.fromXDR(xdr, PASS_PHRASE);
    transaction.sign(keypair);

    if (adapter === freighterAdapter) {
      freighter.signTransaction.mockResolvedValue({
        signedTxXdr: transaction.toXDR(),
        signerAddress: other.publicKey(),
      });
    }

    await expect(adapter.signTransaction(xdr, {
      networkPassphrase: PASS_PHRASE,
      address: adapter === freighterAdapter ? keypair.publicKey() : other.publicKey(),
    })).rejects.toThrow(/requested address|account|source/i);
  });
});
