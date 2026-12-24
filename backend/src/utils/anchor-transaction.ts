/**
 * Verify that a transaction hash really is the seller's on-chain anchor call.
 *
 * The backend never signs, so the only evidence it has for an anchor is the
 * Horizon transaction. Accepting any 64-hex string would let a caller claim an
 * anchor that never happened (and, because an invoice can only be anchored
 * once, permanently block the seller from anchoring the real proof). This
 * module checks the returned transaction and operation shape without any
 * network access so it can be unit-tested with plain objects.
 *
 * The receipt contract's entry point is
 * `anchor(seller: Address, invoice_id: String, digest: Bytes)`; the anchor is
 * keyed by the seller, so the seller argument must be the invoice owner.
 */
import * as StellarSdk from '@stellar/stellar-sdk';
import { NETWORK_PASSPHRASE } from '../config/stellar';

export type AnchorTransactionFailure =
  | 'TRANSACTION_FAILED'
  | 'WRONG_SOURCE'
  | 'NO_ANCHOR_OPERATION';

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

function sameArguments(expected: string[], observed: unknown[]): boolean {
  return (
    Array.isArray(observed) &&
    expected.length === observed.length &&
    expected.every((argument, index) => argument === observed[index])
  );
}

function operationsMatchFunction(
  expected: string[],
  input: { contractId: string; operations: any[] },
  functionName: string,
): boolean {
  for (const operation of input.operations ?? []) {
    if (operation?.type !== 'invoke_host_function') continue;
    const call = operation.function?.invoke_contract;
    if (!call) continue;
    if ((call.contract_id ?? call.contract) !== input.contractId) continue;
    if (call.function_name !== functionName) continue;
    if (sameArguments(expected, call.args ?? [])) return true;
  }
  return false;
}

function operationsMatch(expected: string[], input: AnchorArguments & { operations: any[] }): boolean {
  return operationsMatchFunction(expected, input, 'anchor');
}

/**
 * True when `operations` contains the `anchor(seller, invoice_id, digest)`
 * invocation for `contractId` with exactly the expected arguments.
 */
export function anchorOperationMatches(
  input: AnchorArguments & { operations: any[] },
): AnchorTransactionCheck {
  try {
    return operationsMatch(expectedArguments(input), input)
      ? { ok: true }
      : { ok: false, reason: 'NO_ANCHOR_OPERATION' };
  } catch {
    return { ok: false, reason: 'NO_ANCHOR_OPERATION' };
  }
}

/**
 * Validate a Horizon transaction receipt as a `anchor_batch(seller, root,
 * leaf_count)` call for this contract.
 *
 * Batch anchors are write-once per `(seller, root)`, so the backend must see
 * the real transaction before it marks invoices as anchored.
 */
export function verifyBatchAnchorTransaction(input: {
  transaction: any;
  operations: any[];
  sellerPublicKey: string;
  contractId: string;
  root: string;
  leafCount: number;
}): AnchorTransactionCheck {
  const { transaction } = input;

  if (!transaction || transaction.successful !== true) {
    return { ok: false, reason: 'TRANSACTION_FAILED' };
  }

  if (transaction.source_account !== input.sellerPublicKey) {
    return { ok: false, reason: 'WRONG_SOURCE' };
  }

  let expected: string[];
  try {
    if (typeof input.root !== 'string' || !DIGEST_HEX.test(input.root.trim())) {
      throw new Error('Root must be 32 bytes of hexadecimal');
    }
    if (!Number.isInteger(input.leafCount) || input.leafCount <= 0) {
      throw new Error('Leaf count must be a positive integer');
    }
    expected = [
      new StellarSdk.Address(input.sellerPublicKey).toScVal(),
      StellarSdk.nativeToScVal(Buffer.from(input.root.trim(), 'hex'), { type: 'bytes' }),
      StellarSdk.nativeToScVal(input.leafCount, { type: 'u32' }),
    ].map((argument) => argument.toXDR('base64'));
  } catch {
    return { ok: false, reason: 'NO_ANCHOR_OPERATION' };
  }

  try {
    const matched =
      typeof transaction.envelope_xdr === 'string'
        ? envelopeMatchesFunction(expected, input, transaction.envelope_xdr, 'anchor_batch')
        : operationsMatchFunction(expected, input, 'anchor_batch');
    return matched ? { ok: true } : { ok: false, reason: 'NO_ANCHOR_OPERATION' };
  } catch {
    return { ok: false, reason: 'NO_ANCHOR_OPERATION' };
  }
}

/** Decode the signed envelope and look for the exact anchor invocation. */
function envelopeMatchesFunction(
  expected: string[],
  input: { sellerPublicKey: string; contractId: string },
  envelope: string,
  functionName: string,
): boolean {
  const decoded = StellarSdk.TransactionBuilder.fromXDR(envelope, NETWORK_PASSPHRASE);
  const transaction =
    decoded instanceof StellarSdk.FeeBumpTransaction ? decoded.innerTransaction : decoded;
  if (transaction.source !== input.sellerPublicKey) return false;
  return transaction.operations.some((operation) => {
    if (operation.type !== 'invokeHostFunction') return false;
    if (operation.func.switch().name !== 'hostFunctionTypeInvokeContract') return false;
    const call = operation.func.invokeContract();
    return (
      StellarSdk.Address.fromScAddress(call.contractAddress()).toString() === input.contractId &&
      call.functionName().toString() === functionName &&
      sameArguments(
        expected,
        call.args().map((argument) => argument.toXDR('base64')),
      )
    );
  });
}

function envelopeMatches(expected: string[], input: AnchorArguments, envelope: string): boolean {
  return envelopeMatchesFunction(expected, input, envelope, 'anchor');
}

/**
 * Validate a Horizon transaction receipt as the anchor for this invoice.
 *
 * The transaction must be successful, sourced by the owning seller's wallet,
 * and contain the expected `anchor(seller, invoice_id, digest)` contract call.
 * When Horizon returns the envelope XDR it is decoded and checked as the
 * authoritative record of what was signed.
 */
export function verifyAnchorTransaction(input: {
  transaction: any;
  operations: any[];
  sellerPublicKey: string;
  contractId: string;
  invoiceId: string;
  digest: string;
}): AnchorTransactionCheck {
  const { transaction } = input;

  if (!transaction || transaction.successful !== true) {
    return { ok: false, reason: 'TRANSACTION_FAILED' };
  }

  if (transaction.source_account !== input.sellerPublicKey) {
    return { ok: false, reason: 'WRONG_SOURCE' };
  }

  try {
    const expected = expectedArguments(input);
    const matched =
      typeof transaction.envelope_xdr === 'string'
        ? envelopeMatches(expected, input, transaction.envelope_xdr)
        : operationsMatch(expected, input);
    return matched ? { ok: true } : { ok: false, reason: 'NO_ANCHOR_OPERATION' };
  } catch {
    return { ok: false, reason: 'NO_ANCHOR_OPERATION' };
  }
}
