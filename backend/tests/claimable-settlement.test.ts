import { describe, expect, it } from 'vitest';
import { CLAIMABLE_RECLAIM_GRACE_MS, verifyClaimableCreation } from '../src/utils/claimable-settlement';

const seller = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const payer = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

function fixture() {
  const expiresAt = new Date(Date.now() + 60_000);
  const reclaimAt = new Date(expiresAt.getTime() + CLAIMABLE_RECLAIM_GRACE_MS);
  const invoice = {
    id: 'invoice',
    status: 'PENDING',
    sellerPublicKey: seller,
    amount: 12.5,
    receivedAmount: '0',
    assetCode: 'XLM',
    memo: 'CLAIMABLE-123',
    expiresAt,
  };
  const tx = {
    successful: true,
    source_account: payer,
    memo: 'CLAIMABLE-123',
    memo_type: 'text',
    ledger_sequence: 123,
    created_at: new Date().toISOString(),
    preconditions: {
      timebounds: { min_time: '0', max_time: String(Math.floor(expiresAt.getTime() / 1000)) },
    },
  };
  const operations = [{
    type: 'create_claimable_balance',
    source_account: payer,
    balance_id: '00000000'.repeat(8),
    asset_type: 'native',
    amount: '12.5',
    claimants: [
      { destination: seller, predicate: { unconditional: true } },
      { destination: payer, predicate: { not: { before_absolute_time: reclaimAt.toISOString() } } },
    ],
  }];
  return { invoice, tx, operations };
}

describe('claimable balance settlement', () => {
  it('accepts the exact asset, amount, memo, seller claimant, and time-limited payer reclaim', () => {
    const { invoice, tx, operations } = fixture();
    expect(verifyClaimableCreation(invoice, tx, operations)).toMatchObject({
      ok: true,
      balanceId: '00000000'.repeat(8),
      payerPublicKey: payer,
      ledger: 123,
    });
  });

  it.each([
    ['payer can reclaim immediately', (claimants: any[]) => {
      claimants[1].predicate = { unconditional: true };
    }],
    ['an extra claimant', (claimants: any[]) => {
      claimants.push({ destination: seller, predicate: { unconditional: true } });
    }],
    ['seller is conditional', (claimants: any[]) => {
      claimants[0].predicate = { not: { before_absolute_time: '2030-01-01T00:00:00Z' } };
    }],
  ])('rejects %s', (_case, mutate) => {
    const { invoice, tx, operations } = fixture();
    mutate(operations[0].claimants);
    expect(verifyClaimableCreation(invoice, tx, operations).ok).toBe(false);
  });

  it('rejects a claimable payment with a different asset or memo', () => {
    const { invoice, tx, operations } = fixture();
    operations[0].asset_type = 'credit_alphanum4';
    operations[0].asset_code = 'USD';
    operations[0].asset_issuer = seller;
    expect(verifyClaimableCreation(invoice, tx, operations).ok).toBe(false);
  });
});
