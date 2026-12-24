import { describe, expect, it } from 'vitest';
import * as Stellar from '@stellar/stellar-sdk';
import { buildSponsoredTrustline } from '../src/services/trustline-sponsor';
import type { Invoice } from '../src/storage/memory-storage';

const payer = Stellar.Keypair.random();
const sponsor = Stellar.Keypair.random();
const issuer = Stellar.Keypair.random().publicKey();
const now = Math.floor(Date.now() / 1000);
const reserve = 5000000n;
const invoice = {
  id: 'invoice-id', sellerPublicKey: Stellar.Keypair.random().publicKey(),
  assetCode: 'USDC', assetIssuer: issuer, status: 'PENDING',
  sponsorshipEnabled: true, expiresAt: new Date((now + 500) * 1000),
} as Invoice;

function account(id: string, balance: string, balances: object[] = []) {
  return Object.assign(new Stellar.Account(id, '123'), {
    subentry_count: 0, num_sponsoring: 0, num_sponsored: 0,
    balances: [{ asset_type: 'native', balance, selling_liabilities: '0' }, ...balances],
  }) as unknown as Stellar.Horizon.AccountResponse;
}

function build(overrides: Partial<Parameters<typeof buildSponsoredTrustline>[0]> = {}) {
  return buildSponsoredTrustline({ invoice, payer: account(payer.publicKey(), '1.0001'),
    sponsor: account(sponsor.publicKey(), '2.0000000'), signer: sponsor,
    reserve, now, passphrase: Stellar.Networks.TESTNET, ...overrides });
}

describe('sponsored trustline opening', () => {
  it('signs exactly a begin/change/end reserve envelope with payer source and bounded lifetime', () => {
    const grant = build();
    const tx = Stellar.TransactionBuilder.fromXDR(grant.xdr, Stellar.Networks.TESTNET) as Stellar.Transaction;
    expect(tx.source).toBe(payer.publicKey());
    expect(tx.sequence).toBe('124');
    expect(tx.operations.map(op => op.type)).toEqual([
      'beginSponsoringFutureReserves', 'changeTrust', 'endSponsoringFutureReserves',
    ]);
    expect(tx.operations[0]).toMatchObject({ source: sponsor.publicKey(), sponsoredId: payer.publicKey() });
    const trust = tx.operations[1] as Stellar.Operation.ChangeTrust;
    expect(trust.line).toEqual(new Stellar.Asset('USDC', issuer));
    expect(tx.operations[2].source).toBeUndefined();
    expect(tx.memo.type).toBe('none');
    expect(Number(tx.timeBounds?.maxTime)).toBe(now + 120);
    expect(tx.hash().toString('hex')).toBe(grant.hash);
    expect(tx.signatures).toHaveLength(1);
    expect(sponsor.verify(tx.hash(), tx.signatures[0].signature())).toBe(true);
    tx.sign(payer);
    expect(tx.signatures).toHaveLength(2);
  });

  it('rejects an expired, native, settled or disabled invoice', () => {
    for (const patch of [{ expiresAt: new Date(now * 1000) }, { assetCode: 'XLM' },
      { status: 'PAID' as const }, { sponsorshipEnabled: false }]) {
      expect(() => build({ invoice: { ...invoice, ...patch } })).toThrow(/cannot receive/);
    }
  });

  it('requires a missing trustline and real reserve need; refuses when the sponsor cannot fund it', () => {
    expect(() => build({ payer: account(payer.publicKey(), '1.0001', [
      { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: issuer, balance: '0' },
    ]) })).toThrow(/already has/);
    expect(() => build({ payer: account(payer.publicKey(), '2') })).toThrow(/enough XLM/);
    expect(() => build({ payer: account(payer.publicKey(), '1') })).toThrow(/transaction fee/);
    expect(() => build({ sponsor: account(sponsor.publicKey(), '1.1') })).toThrow(/insufficient reserve/);
  });

  it('refuses to sponsor the same account as the invoice seller or sponsor', () => {
    expect(() => build({ invoice: { ...invoice, sellerPublicKey: payer.publicKey() } })).toThrow(/Invalid payer/);
    expect(() => build({ payer: account(sponsor.publicKey(), '1.0001') })).toThrow(/Invalid payer/);
  });
});
