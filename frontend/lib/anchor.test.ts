import { Account, Address, Keypair, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { expect, it } from 'vitest';
import { buildAnchorTransactionXdr } from './anchor';
import { NETWORK_PASSPHRASE } from './stellar';

it('builds an anchor invocation with the seller argument from the generated contract interface', () => {
  const seller = Keypair.random().publicKey();
  const account = new Account(seller, '1');
  const id = 'CAHNOK7N5IAL7W3ICDHS4EE7PUZSY4CRRCCNUS7AVONFC7VHT4ULVC7N';
  const digest = '39'.repeat(32);
  const tx = TransactionBuilder.fromXDR(buildAnchorTransactionXdr(account, id, 'invoice-1', digest), NETWORK_PASSPHRASE);
  expect(tx).toBeInstanceOf(Transaction);
  const operation = (tx as Transaction).operations[0];
  if (operation.type !== 'invokeHostFunction') throw new Error('Expected a Soroban invocation');
  const call = operation.func.invokeContract();
  const [sellerArg, invoiceArg, digestArg] = call.args();
  expect(Address.fromScVal(sellerArg).toString()).toBe(seller);
  expect(invoiceArg.str().toString()).toBe('invoice-1');
  expect(digestArg.bytes().toString('hex')).toBe(digest);
});
