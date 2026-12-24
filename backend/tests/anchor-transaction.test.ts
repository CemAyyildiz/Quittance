import { describe, expect, it } from 'vitest';
import * as StellarSdk from '@stellar/stellar-sdk';

import { anchorOperationMatches, verifyAnchorTransaction } from '../src/utils/anchor-transaction';
import { NETWORK_PASSPHRASE } from '../src/config/stellar';

const SELLER = StellarSdk.Keypair.random().publicKey();
const OTHER = StellarSdk.Keypair.random().publicKey();
const CONTRACT_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const INVOICE_ID = '11111111-1111-1111-1111-111111111111';
const DIGEST = 'ab'.repeat(32);

function args(seller = SELLER, invoiceId = INVOICE_ID, digest = DIGEST) {
  return [
    new StellarSdk.Address(seller).toScVal(),
    StellarSdk.nativeToScVal(invoiceId, { type: 'string' }),
    StellarSdk.nativeToScVal(Buffer.from(digest, 'hex'), { type: 'bytes' }),
  ];
}

function horizonOperation(callArgs: StellarSdk.xdr.ScVal[], fn = 'anchor', contractId = CONTRACT_ID) {
  return {
    type: 'invoke_host_function',
    function: {
      invoke_contract: {
        contract_id: contractId,
        function_name: fn,
        args: callArgs.map((value) => value.toXDR('base64')),
      },
    },
  };
}

function envelope(source: string, callArgs: StellarSdk.xdr.ScVal[], fn = 'anchor') {
  return new StellarSdk.TransactionBuilder(new StellarSdk.Account(source, '1'), {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(new StellarSdk.Contract(CONTRACT_ID).call(fn, ...callArgs))
    .setTimeout(30)
    .build()
    .toEnvelope()
    .toXDR('base64');
}

const expected = {
  sellerPublicKey: SELLER,
  contractId: CONTRACT_ID,
  invoiceId: INVOICE_ID,
  digest: DIGEST,
};

describe('verifyAnchorTransaction', () => {
  it('accepts the seller-keyed anchor(seller, invoice_id, digest) operation', () => {
    expect(
      verifyAnchorTransaction({
        ...expected,
        transaction: { successful: true, source_account: SELLER },
        operations: [horizonOperation(args())],
      }),
    ).toEqual({ ok: true });
  });

  it('rejects the legacy two-argument call', () => {
    const [, invoiceId, digest] = args();
    expect(
      verifyAnchorTransaction({
        ...expected,
        transaction: { successful: true, source_account: SELLER },
        operations: [horizonOperation([invoiceId, digest])],
      }),
    ).toEqual({ ok: false, reason: 'NO_ANCHOR_OPERATION' });
  });

  it('rejects an anchor keyed to another seller, invoice or digest', () => {
    for (const callArgs of [args(OTHER), args(SELLER, 'other-invoice'), args(SELLER, INVOICE_ID, 'cd'.repeat(32))]) {
      expect(
        verifyAnchorTransaction({
          ...expected,
          transaction: { successful: true, source_account: SELLER },
          operations: [horizonOperation(callArgs)],
        }),
      ).toEqual({ ok: false, reason: 'NO_ANCHOR_OPERATION' });
    }
  });

  it('rejects another contract or function', () => {
    const other = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
    for (const operation of [horizonOperation(args(), 'get_anchor'), horizonOperation(args(), 'anchor', other)]) {
      expect(
        anchorOperationMatches({ ...expected, operations: [operation] }),
      ).toEqual({ ok: false, reason: 'NO_ANCHOR_OPERATION' });
    }
  });

  it('requires an explicitly successful transaction', () => {
    for (const transaction of [undefined, { source_account: SELLER }, { successful: false, source_account: SELLER }]) {
      expect(
        verifyAnchorTransaction({ ...expected, transaction, operations: [horizonOperation(args())] }),
      ).toEqual({ ok: false, reason: 'TRANSACTION_FAILED' });
    }
  });

  it('requires the seller as transaction source, even when the field is missing', () => {
    for (const transaction of [{ successful: true }, { successful: true, source_account: OTHER }]) {
      expect(
        verifyAnchorTransaction({ ...expected, transaction, operations: [horizonOperation(args())] }),
      ).toEqual({ ok: false, reason: 'WRONG_SOURCE' });
    }
  });

  it('checks the signed envelope when Horizon returns it', () => {
    const good = envelope(SELLER, args());
    expect(
      verifyAnchorTransaction({
        ...expected,
        transaction: { successful: true, source_account: SELLER, envelope_xdr: good },
        operations: [],
      }),
    ).toEqual({ ok: true });

    // The envelope is authoritative: matching Horizon operations do not help.
    const wrongArgs = envelope(SELLER, args(OTHER));
    expect(
      verifyAnchorTransaction({
        ...expected,
        transaction: { successful: true, source_account: SELLER, envelope_xdr: wrongArgs },
        operations: [horizonOperation(args())],
      }),
    ).toEqual({ ok: false, reason: 'NO_ANCHOR_OPERATION' });
  });

  it('treats an undecodable envelope or digest as no anchor operation', () => {
    expect(
      verifyAnchorTransaction({
        ...expected,
        transaction: { successful: true, source_account: SELLER, envelope_xdr: 'not-xdr' },
        operations: [horizonOperation(args())],
      }),
    ).toEqual({ ok: false, reason: 'NO_ANCHOR_OPERATION' });
    expect(
      verifyAnchorTransaction({
        ...expected,
        digest: undefined as unknown as string,
        transaction: { successful: true, source_account: SELLER },
        operations: [horizonOperation(args())],
      }),
    ).toEqual({ ok: false, reason: 'NO_ANCHOR_OPERATION' });
  });
});
