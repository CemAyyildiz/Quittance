import { describe, expect, it } from 'vitest';
import * as StellarSdk from '@stellar/stellar-sdk';

import { verifyAnchorTransaction } from '../src/utils/anchor-transaction';
import { NETWORK_PASSPHRASE } from '../src/config/stellar';

const SELLER = StellarSdk.Keypair.random().publicKey();
const OTHER = StellarSdk.Keypair.random().publicKey();
const CONTRACT_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const OTHER_CONTRACT_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
const INVOICE_ID = '11111111-1111-1111-1111-111111111111';
const DIGEST = 'ab'.repeat(32);

function args(seller = SELLER, invoiceId = INVOICE_ID, digest = DIGEST) {
  return [
    new StellarSdk.Address(seller).toScVal(),
    StellarSdk.nativeToScVal(invoiceId, { type: 'string' }),
    StellarSdk.nativeToScVal(Buffer.from(digest, 'hex'), { type: 'bytes' }),
  ];
}

function envelope(
  source: string,
  callArgs: StellarSdk.xdr.ScVal[],
  fn = 'anchor',
  contractId = CONTRACT_ID,
) {
  return new StellarSdk.TransactionBuilder(new StellarSdk.Account(source, '1'), {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(new StellarSdk.Contract(contractId).call(fn, ...callArgs))
    .setTimeout(30)
    .build()
    .toXDR();
}

function envelopeWithSellerAuthorization(): string {
  const invokeArgs = new StellarSdk.xdr.InvokeContractArgs({
    contractAddress: new StellarSdk.Address(CONTRACT_ID).toScAddress(),
    functionName: 'anchor',
    args: args(),
  });
  const authorizedFunction =
    StellarSdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      invokeArgs,
    );
  const auth = new StellarSdk.xdr.SorobanAuthorizationEntry({
    credentials: StellarSdk.xdr.SorobanCredentials.sorobanCredentialsAddress(
      new StellarSdk.xdr.SorobanAddressCredentials({
        address: new StellarSdk.Address(SELLER).toScAddress(),
        nonce: new StellarSdk.xdr.Int64(1),
        signatureExpirationLedger: 100,
        signature: StellarSdk.xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new StellarSdk.xdr.SorobanAuthorizedInvocation({
      function: authorizedFunction,
      subInvocations: [],
    }),
  });
  const operation = StellarSdk.Operation.invokeHostFunction({
    func: StellarSdk.xdr.HostFunction.hostFunctionTypeInvokeContract(invokeArgs),
    auth: [auth],
  });
  return new StellarSdk.TransactionBuilder(new StellarSdk.Account(OTHER, '1'), {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(operation)
    .setTimeout(30)
    .build()
    .toXDR();
}

const expected = {
  sellerPublicKey: SELLER,
  contractId: CONTRACT_ID,
  invoiceId: INVOICE_ID,
  digest: DIGEST,
};

function verify(envelopeXdr: string, status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND' = 'SUCCESS') {
  return verifyAnchorTransaction({ ...expected, status, envelopeXdr });
}

describe('verifyAnchorTransaction', () => {
  it('accepts a successful signed envelope with the seller-keyed anchor call', () => {
    expect(verify(envelope(SELLER, args()))).toEqual({ ok: true });
  });

  it('accepts an explicitly authorized seller when another account is transaction source', () => {
    expect(verify(envelopeWithSellerAuthorization())).toEqual({ ok: true });
  });

  it('rejects a matching call without seller authorization', () => {
    expect(verify(envelope(OTHER, args()))).toEqual({
      ok: false,
      reason: 'NOT_AUTHORISED',
    });
  });

  it('accepts a fee-bumped envelope and checks the inner transaction', () => {
    const inner = StellarSdk.TransactionBuilder.fromXDR(
      envelope(SELLER, args()),
      NETWORK_PASSPHRASE,
    ) as StellarSdk.Transaction;
    const feeBump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
      OTHER,
      '100',
      inner,
      NETWORK_PASSPHRASE,
    );
    expect(verify(feeBump.toXDR())).toEqual({ ok: true });
  });

  it('rejects transactions that have not succeeded or are not final', () => {
    expect(verify(envelope(SELLER, args()), 'FAILED')).toEqual({
      ok: false,
      reason: 'TX_FAILED',
    });
    expect(verify('', 'NOT_FOUND')).toEqual({
      ok: false,
      reason: 'TX_NOT_FINAL',
    });
  });

  it('rejects a wrong contract, function, seller, invoice, or digest', () => {
    expect(verify(envelope(SELLER, args(), 'anchor', OTHER_CONTRACT_ID))).toEqual({
      ok: false,
      reason: 'WRONG_CONTRACT',
    });
    expect(verify(envelope(SELLER, args(), 'get_anchor'))).toEqual({
      ok: false,
      reason: 'WRONG_FUNCTION',
    });
    expect(verify(envelope(SELLER, args(OTHER)))).toEqual({
      ok: false,
      reason: 'WRONG_SELLER',
    });
    expect(verify(envelope(SELLER, args(SELLER, 'other-invoice')))).toEqual({
      ok: false,
      reason: 'WRONG_INVOICE',
    });
    const wrongDigestEnvelope = envelope(SELLER, args(SELLER, INVOICE_ID, 'cd'.repeat(32)));
    expect(verify(wrongDigestEnvelope)).toEqual({
      ok: false,
      reason: 'WRONG_DIGEST',
    });
  });

  it('rejects an undecodable envelope and malformed expected digest', () => {
    expect(verify('not-xdr')).toEqual({ ok: false, reason: 'INVALID_ENVELOPE' });
    expect(
      verifyAnchorTransaction({
        ...expected,
        digest: 'not-a-digest',
        status: 'SUCCESS',
        envelopeXdr: envelope(SELLER, args()),
      }),
    ).toEqual({ ok: false, reason: 'INVALID_ENVELOPE' });
  });
});
