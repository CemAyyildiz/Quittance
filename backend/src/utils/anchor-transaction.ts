/**
 * Verify a successful Soroban RPC transaction by decoding its signed envelope.
 *
 * The receipt contract's entry point is
 * `anchor(seller: Address, invoice_id: String, digest: Bytes)`; the anchor is
 * keyed by the seller, so the seller argument must be the invoice owner.
 */
import * as StellarSdk from '@stellar/stellar-sdk';
import { NETWORK_PASSPHRASE } from '../config/stellar';

export type AnchorTransactionFailure =
  | 'TX_FAILED'
  | 'TX_NOT_FINAL'
  | 'WRONG_CONTRACT'
  | 'WRONG_FUNCTION'
  | 'WRONG_SELLER'
  | 'WRONG_INVOICE'
  | 'WRONG_DIGEST'
  | 'NOT_AUTHORISED'
  | 'INVALID_ENVELOPE';

export type AnchorTransactionCheck =
  | { ok: true }
  | { ok: false; reason: AnchorTransactionFailure };

type AnchorArguments = {
  contractId: string;
  invoiceId: string;
  digest: string;
  sellerPublicKey: string;
};

const DIGEST_HEX = /^[0-9a-fA-F]{64}$/;

/**
 * The exact `anchor(seller, invoice_id, digest)` arguments, as base64 XDR.
 * Throws when an input cannot be encoded (for example a malformed key).
 */
function expectedArguments(input: AnchorArguments): string[] {
  if (typeof input.digest !== 'string' || !DIGEST_HEX.test(input.digest.trim())) {
    throw new Error('Digest must be 32 bytes of hexadecimal');
  }
  return [
    new StellarSdk.Address(input.sellerPublicKey).toScVal(),
    StellarSdk.nativeToScVal(input.invoiceId, { type: 'string' }),
    StellarSdk.nativeToScVal(Buffer.from(input.digest.trim(), 'hex'), { type: 'bytes' }),
  ].map((argument) => argument.toXDR('base64'));
}

function sameArguments(expected: string[], observed: string[]): boolean {
  return expected.every((argument, index) => argument === observed[index]);
}

function baseAccount(address: string): string {
  return StellarSdk.StrKey.isValidMed25519PublicKey(address)
    ? StellarSdk.extractBaseAddress(address)
    : address;
}

function sellerAuthorized(
  operation: { auth?: StellarSdk.xdr.SorobanAuthorizationEntry[] },
  source: string,
  seller: string,
): boolean {
  if (baseAccount(source) === seller) return true;
  return (operation.auth ?? []).some((entry: StellarSdk.xdr.SorobanAuthorizationEntry) => {
    const credentials = entry.credentials();
    if (credentials.switch().name !== 'sorobanCredentialsAddress') return false;
    return (
      StellarSdk.Address.fromScAddress(credentials.address().address()).toString() === seller
    );
  });
}

/**
 * Validate Soroban RPC's transaction status and signed envelope. The envelope
 * is authoritative; Horizon's operation representation is not used.
 */
export function verifyAnchorTransaction(input: {
  status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
  envelopeXdr?: string;
  sellerPublicKey: string;
  contractId: string;
  invoiceId: string;
  digest: string;
}): AnchorTransactionCheck {
  if (input.status === 'FAILED') return { ok: false, reason: 'TX_FAILED' };
  if (input.status === 'NOT_FOUND') return { ok: false, reason: 'TX_NOT_FINAL' };
  if (!input.envelopeXdr) return { ok: false, reason: 'INVALID_ENVELOPE' };

  try {
    const expected = expectedArguments(input);
    const decoded = StellarSdk.TransactionBuilder.fromXDR(
      input.envelopeXdr,
      NETWORK_PASSPHRASE,
    );
    const transaction =
      decoded instanceof StellarSdk.FeeBumpTransaction ? decoded.innerTransaction : decoded;
    let sawAnchor = false;
    for (const operation of transaction.operations) {
      if (operation.type !== 'invokeHostFunction') continue;
      if (operation.func.switch().name !== 'hostFunctionTypeInvokeContract') continue;
      const call = operation.func.invokeContract();
      if (StellarSdk.Address.fromScAddress(call.contractAddress()).toString() !== input.contractId) {
        continue;
      }
      sawAnchor = true;
      if (call.functionName().toString() !== 'anchor') {
        return { ok: false, reason: 'WRONG_FUNCTION' };
      }
      const args = call.args();
      if (args.length !== 3 || !sameArguments(expected, args.map((arg) => arg.toXDR('base64')))) {
        const sellerArg = args[0]
          ? args[0].toXDR('base64')
          : '';
        const invoiceArg = args[1]
          ? args[1].toXDR('base64')
          : '';
        if (sellerArg !== expected[0]) return { ok: false, reason: 'WRONG_SELLER' };
        if (invoiceArg !== expected[1]) return { ok: false, reason: 'WRONG_INVOICE' };
        return { ok: false, reason: 'WRONG_DIGEST' };
      }
      if (baseAccount(transaction.source) !== input.sellerPublicKey &&
          !sellerAuthorized(operation, transaction.source, input.sellerPublicKey)) {
        return { ok: false, reason: 'NOT_AUTHORISED' };
      }
      return { ok: true };
    }
    return { ok: false, reason: sawAnchor ? 'WRONG_FUNCTION' : 'WRONG_CONTRACT' };
  } catch {
    return { ok: false, reason: 'INVALID_ENVELOPE' };
  }
}

export type BatchAnchorTransactionFailure =
  | 'TX_FAILED'
  | 'TX_NOT_FINAL'
  | 'WRONG_CONTRACT'
  | 'WRONG_FUNCTION'
  | 'WRONG_SELLER'
  | 'WRONG_ROOT'
  | 'WRONG_LEAF_COUNT'
  | 'NOT_AUTHORISED'
  | 'INVALID_ENVELOPE';

export type BatchAnchorTransactionCheck =
  | { ok: true }
  | { ok: false; reason: BatchAnchorTransactionFailure };

/**
 * Validate Soroban RPC's transaction status and signed envelope as the
 * `anchor_batch(seller, root, leaf_count)` call for this contract. Same model
 * as `verifyAnchorTransaction`: the envelope is authoritative and Horizon is
 * not consulted.
 */
export function verifyBatchAnchorTransaction(input: {
  status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
  envelopeXdr?: string;
  sellerPublicKey: string;
  contractId: string;
  root: string;
  leafCount: number;
}): BatchAnchorTransactionCheck {
  if (input.status === 'FAILED') return { ok: false, reason: 'TX_FAILED' };
  if (input.status === 'NOT_FOUND') return { ok: false, reason: 'TX_NOT_FINAL' };
  if (!input.envelopeXdr) return { ok: false, reason: 'INVALID_ENVELOPE' };

  try {
    if (typeof input.root !== 'string' || !DIGEST_HEX.test(input.root.trim())) {
      throw new Error('Root must be 32 bytes of hexadecimal');
    }
    if (!Number.isInteger(input.leafCount) || input.leafCount <= 0) {
      throw new Error('Leaf count must be a positive integer');
    }
    const expected = [
      new StellarSdk.Address(input.sellerPublicKey).toScVal(),
      StellarSdk.nativeToScVal(Buffer.from(input.root.trim(), 'hex'), { type: 'bytes' }),
      StellarSdk.nativeToScVal(input.leafCount, { type: 'u32' }),
    ].map((argument) => argument.toXDR('base64'));
    const decoded = StellarSdk.TransactionBuilder.fromXDR(
      input.envelopeXdr,
      NETWORK_PASSPHRASE,
    );
    const transaction =
      decoded instanceof StellarSdk.FeeBumpTransaction ? decoded.innerTransaction : decoded;
    let sawContract = false;
    for (const operation of transaction.operations) {
      if (operation.type !== 'invokeHostFunction') continue;
      if (operation.func.switch().name !== 'hostFunctionTypeInvokeContract') continue;
      const call = operation.func.invokeContract();
      if (StellarSdk.Address.fromScAddress(call.contractAddress()).toString() !== input.contractId) {
        continue;
      }
      sawContract = true;
      if (call.functionName().toString() !== 'anchor_batch') {
        return { ok: false, reason: 'WRONG_FUNCTION' };
      }
      const args = call.args().map((arg) => arg.toXDR('base64'));
      if (args.length !== 3 || !sameArguments(expected, args)) {
        if (args[0] !== expected[0]) return { ok: false, reason: 'WRONG_SELLER' };
        if (args[1] !== expected[1]) return { ok: false, reason: 'WRONG_ROOT' };
        return { ok: false, reason: 'WRONG_LEAF_COUNT' };
      }
      if (!sellerAuthorized(operation, transaction.source, input.sellerPublicKey)) {
        return { ok: false, reason: 'NOT_AUTHORISED' };
      }
      return { ok: true };
    }
    return { ok: false, reason: sawContract ? 'WRONG_FUNCTION' : 'WRONG_CONTRACT' };
  } catch {
    return { ok: false, reason: 'INVALID_ENVELOPE' };
  }
}
