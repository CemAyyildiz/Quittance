import * as StellarSdk from '@stellar/stellar-sdk';
import { WalletAdapterError } from './types';

export function validateSignedEnvelopeSource(
  xdr: string,
  address: string,
  networkPassphrase: string,
): string {
  let envelope: StellarSdk.Transaction | StellarSdk.FeeBumpTransaction;
  try {
    envelope = StellarSdk.TransactionBuilder.fromXDR(xdr, networkPassphrase);
  } catch (error) {
    throw new WalletAdapterError('Unsupported', 'Wallet returned an invalid transaction envelope', { cause: error });
  }

  const source = envelope instanceof StellarSdk.FeeBumpTransaction
    ? envelope.feeSource
    : envelope.source;
  if (source !== address) {
    throw new WalletAdapterError('Unsupported', 'Wallet signed an envelope for a different account');
  }
  return envelope.toXDR();
}
