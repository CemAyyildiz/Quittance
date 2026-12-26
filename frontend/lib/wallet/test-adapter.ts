import * as StellarSdk from '@stellar/stellar-sdk';
import { WalletAdapterError, type WalletAdapter, type WalletSignOptions } from './types';

/** Deterministic wallet implementation for tests; it is not registered at runtime. */
export class InMemoryWalletAdapter implements WalletAdapter {
  readonly id = 'test';
  readonly name = 'In-memory test wallet';
  private readonly listeners = new Set<(address: string | null) => void>();

  constructor(
    private readonly keypair: StellarSdk.Keypair,
    private readonly networkPassphrase: string,
  ) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async connect(): Promise<string> {
    this.listeners.forEach((listener) => listener(this.keypair.publicKey()));
    return this.keypair.publicKey();
  }

  async getAddress(): Promise<string> {
    return this.keypair.publicKey();
  }

  async getNetwork(): Promise<string> {
    return this.networkPassphrase;
  }

  async signTransaction(xdr: string, options: WalletSignOptions): Promise<string> {
    if (options.address !== this.keypair.publicKey()) {
      throw new WalletAdapterError('Unsupported', 'Requested address does not match the test wallet');
    }
    if (options.networkPassphrase !== this.networkPassphrase) {
      throw new WalletAdapterError('WrongNetwork', 'Requested network does not match the test wallet');
    }
    const transaction = StellarSdk.TransactionBuilder.fromXDR(xdr, this.networkPassphrase);
    if (!(transaction instanceof StellarSdk.Transaction)) {
      throw new WalletAdapterError('Unsupported', 'The test adapter only signs regular transactions');
    }
    if (transaction.source !== this.keypair.publicKey()) {
      throw new WalletAdapterError('Unsupported', 'Transaction source does not match the test wallet');
    }
    transaction.sign(this.keypair);
    return transaction.toXDR();
  }

  onChange(listener: (address: string | null) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
