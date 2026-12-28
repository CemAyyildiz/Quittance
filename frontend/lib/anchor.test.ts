import { Account, Address, Keypair, StrKey, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { buildAnchorTransactionXdr, buildReceiptAnchorTransaction, hexToBytes } from './anchor';
import { NETWORK_PASSPHRASE } from './stellar';

describe('buildAnchorTransactionXdr', () => {
  it('calls anchor(seller, invoice_id, digest) with the signing wallet as seller', () => {
    const seller = Keypair.random().publicKey();
    const account = new Account(seller, '1');
    const id = StrKey.encodeContract(Buffer.alloc(32, 7));
    const digest = '39'.repeat(32);
    const tx = TransactionBuilder.fromXDR(
      buildAnchorTransactionXdr(account, id, 'invoice-1', digest),
      NETWORK_PASSPHRASE,
    );
    expect(tx).toBeInstanceOf(Transaction);
    expect((tx as Transaction).source).toBe(seller);
    const operation = (tx as Transaction).operations[0];
    if (operation.type !== 'invokeHostFunction') throw new Error('Expected a Soroban invocation');
    const call = operation.func.invokeContract();
    expect(Address.fromScAddress(call.contractAddress()).toString()).toBe(id);
    expect(call.functionName().toString()).toBe('anchor');
    const args = call.args();
    expect(args).toHaveLength(3);
    const [sellerArg, invoiceArg, digestArg] = args;
    expect(Address.fromScVal(sellerArg).toString()).toBe(seller);
    expect(invoiceArg.str().toString()).toBe('invoice-1');
    expect(digestArg.bytes().toString('hex')).toBe(digest);
  });

  it('uses the supplied dynamic per-operation fee when building an anchor transaction', () => {
    const seller = Keypair.random().publicKey();
    const account = new Account(seller, '1');
    const id = StrKey.encodeContract(Buffer.alloc(32, 7));
    const digest = '39'.repeat(32);
    const tx = TransactionBuilder.fromXDR(
      buildAnchorTransactionXdr(account, id, 'invoice-2', digest, 750),
      NETWORK_PASSPHRASE,
    ) as Transaction;
    expect(tx.fee).toBe('750');
  });

  it('rejects a digest that is not 32 bytes of hex', () => {
    expect(() => hexToBytes('ab')).toThrow();
    expect(() => hexToBytes('zz'.repeat(32))).toThrow();
  });
});

describe('buildReceiptAnchorTransaction', () => {
  const fields = {
    networkPassphrase: NETWORK_PASSPHRASE,
    txHash: 'ab'.repeat(32),
    ledger: 12345,
    seller: Keypair.random().publicKey(),
    payer: Keypair.random().publicKey(),
    amountStroops: '100000000',
    assetCode: 'XLM',
    assetIssuer: null,
    memo: 'INV-1',
    invoiceId: 'invoice-1',
  };

  it('calls anchor_receipt(seller, fields, expected_digest) with all three arguments', () => {
    const account = new Account(fields.seller, '1');
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));

    const without = buildReceiptAnchorTransaction(account, contractId, fields);
    const call = (without.operations[0] as any).func.invokeContract();
    expect(call.functionName().toString()).toBe('anchor_receipt');
    expect(call.args()).toHaveLength(3);
    expect(Address.fromScVal(call.args()[0]).toString()).toBe(fields.seller);
    expect(call.args()[2].switch().name).toBe('scvVoid');

    const digest = 'cd'.repeat(32);
    const withDigest = buildReceiptAnchorTransaction(account, contractId, fields, digest);
    const expected = (withDigest.operations[0] as any).func.invokeContract().args()[2];
    expect(Buffer.from(expected.bytes()).toString('hex')).toBe(digest);
  });
});
