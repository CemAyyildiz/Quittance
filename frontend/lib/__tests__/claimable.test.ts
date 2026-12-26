import { Account, Networks } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  CLAIMABLE_RECLAIM_GRACE_MS,
  buildClaimTransaction,
  buildClaimableBalanceTransaction,
  claimableReclaimAt,
} from '../claimable';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

describe('claimable balance builders', () => {
  const account = new Account(PAYER, '100');
  const expiresAt = new Date(Date.now() + 86_400_000);

  it('derives the reclaim date from the invoice expiry plus the grace period', () => {
    expect(claimableReclaimAt(expiresAt).getTime()).toBe(
      expiresAt.getTime() + CLAIMABLE_RECLAIM_GRACE_MS,
    );
  });

  it('builds one creation operation with the seller unconditional and the payer reclaiming later', () => {
    const tx = buildClaimableBalanceTransaction(
      {
        sourceAccount: account,
        payerPublicKey: PAYER,
        sellerPublicKey: SELLER,
        amount: '10',
        assetCode: 'XLM',
        memo: 'QT-CLAIM01',
        expiresAt,
      },
      Networks.TESTNET,
    );

    expect(tx.operations).toHaveLength(1);
    const op = tx.operations[0] as any;
    expect(op.type).toBe('createClaimableBalance');
    expect(op.amount).toBe('10.0000000');
    expect(op.asset.isNative()).toBe(true);
    expect(op.claimants).toHaveLength(2);
    expect(op.claimants[0].destination).toBe(SELLER);
    expect(op.claimants[0].predicate.switch().name).toBe('claimPredicateUnconditional');
    expect(op.claimants[1].predicate.switch().name).toBe('claimPredicateNot');
    // The inner predicate of the payer is "before" the reclaim second.
    expect(op.claimants[1].predicate.value().switch().name).toBe('claimPredicateBeforeAbsoluteTime');
    expect(tx.memo.value.toString()).toBe('QT-CLAIM01');
    expect(Number(tx.timeBounds?.maxTime)).toBe(Math.floor(expiresAt.getTime() / 1000));
  });

  it('adds a trustline operation before the claim when the seller still needs one', () => {
    const tx = buildClaimTransaction(
      {
        sourceAccount: account,
        balanceId: '0'.repeat(72),
        amount: '10',
        assetCode: 'USDC',
        assetIssuer: SELLER,
        needsTrustline: true,
      },
      Networks.TESTNET,
    );

    expect(tx.operations.map((op) => op.type)).toEqual(['changeTrust', 'claimClaimableBalance']);
    expect((tx.operations[1] as any).balanceId).toBe('0'.repeat(72));
  });
});
