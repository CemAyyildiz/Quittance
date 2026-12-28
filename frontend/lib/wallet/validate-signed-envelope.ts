import { StrKey, Keypair, TransactionBuilder, FeeBumpTransaction, type Transaction } from '@stellar/stellar-sdk';
import { WalletAdapterError } from './types';

/**
 * Check a signed envelope before it is trusted.
 *
 * The edge case this guards is "the wallet returns a signed envelope for a
 * different account". Comparing the envelope source with the requested address
 * is not enough: a SEP-10 sign-in challenge is sourced by the server and only
 * *signed* by the wallet, so a source check would reject every sign-in. The
 * check here is that the envelope carries a signature made by the requested
 * account over the envelope hash, which is exactly the property that matters.
 */
export function validateSignedEnvelopeSource(
  xdr: string,
  address: string,
  networkPassphrase: string,
): string {
  let envelope: Transaction | FeeBumpTransaction;
  try {
    envelope = TransactionBuilder.fromXDR(xdr, networkPassphrase);
  } catch (error) {
    throw new WalletAdapterError('Unsupported', 'Wallet returned an invalid transaction envelope', {
      cause: error,
    });
  }

  if (!StrKey.isValidEd25519PublicKey(address)) {
    throw new WalletAdapterError('Unsupported', 'Requested account is not a Stellar account');
  }
  const signer = Keypair.fromPublicKey(address);
  const hash = envelope.hash();
  const signed = envelope.signatures.some((signature) => {
    try {
      return signer.verify(hash, signature.signature());
    } catch {
      return false;
    }
  });
  if (!signed) {
    throw new WalletAdapterError('Unsupported', 'Wallet signed an envelope for a different account');
  }
  return envelope.toXDR();
}
