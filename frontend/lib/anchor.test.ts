import { Account, Address, Keypair, StrKey, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { buildAnchorTransactionXdr, hexToBytes } from './anchor';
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
