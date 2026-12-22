/**
 * Verify that a transaction hash really is the seller's on-chain anchor call.
 *
 * The backend never signs, so the only evidence it has for an anchor is the
 * Horizon transaction. Accepting any 64-hex string would let a caller claim an
 * anchor that never happened (and, because an invoice can only be anchored
 * once, permanently block the seller from anchoring the real proof). This
 * module checks the returned transaction and operation shape without any
 * network access so it can be unit-tested with plain objects.
 */
import * as StellarSdk from '@stellar/stellar-sdk';
import binding from '../../../contracts/bindings/receipt-anchor.json';
import { NETWORK_PASSPHRASE } from '../config/stellar';

const anchorSpec = new StellarSdk.contract.Spec(binding.entries);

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

function expectedArguments(input: AnchorArguments) {
  return anchorSpec.funcArgsToScVals('anchor', {
    seller: input.sellerPublicKey,
    invoice_id: input.invoiceId,
    digest: Buffer.from(input.digest, 'hex'),
  }).map((argument) => argument.toXDR('base64'));
}

function sameArguments(expected: string[], observed: unknown[]) {
  return expected.length === observed.length && expected.every((argument, index) => argument === observed[index]);
}

export function anchorOperationMatches(input: AnchorArguments & { operations: any[] }): AnchorTransactionCheck {
  const expected = expectedArguments(input);
  for (const operation of input.operations ?? []) {
    const call = operation?.function?.invoke_contract;
    if (operation?.type === 'invoke_host_function' &&
        (call?.contract_id ?? call?.contract) === input.contractId &&
        call.function_name === 'anchor' && sameArguments(expected, call.args ?? [])) {
      return { ok: true };
    }
  }
  return { ok: false, reason: 'NO_ANCHOR_OPERATION' };
}

function anchorEnvelopeMatches(input: AnchorArguments, envelope: string): boolean {
  const expected = expectedArguments(input);
  const decoded = StellarSdk.TransactionBuilder.fromXDR(envelope, NETWORK_PASSPHRASE);
  const transaction = decoded instanceof StellarSdk.FeeBumpTransaction ? decoded.innerTransaction : decoded;
  if (transaction.source !== input.sellerPublicKey) return false;
  return transaction.operations.some((operation) => {
    if (operation.type !== 'invokeHostFunction' || operation.func.switch().name !== 'hostFunctionTypeInvokeContract') {
      return false;
    }
    const call = operation.func.invokeContract();
    return StellarSdk.Address.fromScAddress(call.contractAddress()).toString() === input.contractId &&
      call.functionName().toString() === 'anchor' &&
      sameArguments(expected, call.args().map((argument) => argument.toXDR('base64')));
  });
}

/**
 * Validate a Horizon transaction receipt as the anchor for this invoice.
 *
 * The transaction must be successful, sourced by the owning seller's wallet,
 * and contain the expected `anchor(seller, invoice_id, digest)` contract call.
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
    if (typeof transaction.envelope_xdr === 'string') {
      return anchorEnvelopeMatches(input, transaction.envelope_xdr)
        ? { ok: true }
        : { ok: false, reason: 'NO_ANCHOR_OPERATION' };
    }
    return anchorOperationMatches(input);
  } catch {
    return { ok: false, reason: 'NO_ANCHOR_OPERATION' };
  }
}
