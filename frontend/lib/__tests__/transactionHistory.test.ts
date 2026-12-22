import { describe, expect, it } from 'vitest';
import { mapHistoryPage, mapHistoryRecord, prependHistoryRows } from '../transactionHistory';

const ME = 'GME';
const tx = { memo: 'INV-1', ledger: 999, created_at: '2026-01-01T00:00:00Z' };
const base = { id: '1', transaction_hash: 'a'.repeat(64), paging_token: 'tok1', transaction_attr: tx, created_at: tx.created_at };

describe('mapHistoryRecord', () => {
  it('payment uses embedded memo and ledger, no follow-up needed', () => {
    const row = mapHistoryRecord({ ...base, type: 'payment', from: 'GX', to: ME, amount: '5', asset_type: 'native' }, ME)!;
    expect(row).toMatchObject({ type: 'received', memo: 'INV-1', ledger: 999, assetCode: 'XLM' });
  });
  it('path strict-receive shows received asset; strict-send shows destination asset', () => {
    const receive = mapHistoryRecord({ ...base, type: 'path_payment_strict_receive', from: 'GX', to: ME, amount: '7', asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: 'GI', source_amount: '70', source_asset_type: 'native' }, ME)!;
    expect(receive).toMatchObject({ amount: '7', assetCode: 'USDC', kind: 'path-payment-strict-receive' });
    const send = mapHistoryRecord({ ...base, type: 'path_payment_strict_send', from: 'GX', to: ME, amount: '70', asset_type: 'native', destination_amount: '7', destination_asset_type: 'credit_alphanum4', destination_asset_code: 'USDC', destination_asset_issuer: 'GI' }, ME)!;
    expect(send).toMatchObject({ amount: '7', assetCode: 'USDC', kind: 'path-payment-strict-send' });
  });
  it('create account and claimable balances map; unknown types skipped', () => {
    expect(mapHistoryRecord({ ...base, type: 'create_account', funder: 'GX', account: ME, starting_balance: '2' }, ME))
      .toMatchObject({ type: 'received', amount: '2', kind: 'create-account' });
    expect(mapHistoryRecord({ ...base, type: 'create_claimable_balance', source_account: 'GX', amount: '3', asset_type: 'native', claimants: [{ destination: ME }] }, ME))
      .toMatchObject({ type: 'received', kind: 'claimable-balance-created' });
    expect(mapHistoryRecord({ ...base, type: 'claim_claimable_balance', source_account: ME }, ME))
      .toMatchObject({ type: 'received', kind: 'claimable-balance-claimed' });
    expect(mapHistoryRecord({ ...base, type: 'manage_offer' }, ME)).toBeNull();
    expect(mapHistoryPage([{ ...base, type: 'manage_offer' }], ME)).toEqual([]);
  });
  it('prepend dedupes by operation id', () => {
    const row = mapHistoryRecord({ ...base, type: 'payment', from: 'GX', to: ME, amount: '5', asset_type: 'native' }, ME)!;
    expect(prependHistoryRows([row], [row])).toHaveLength(1);
    expect(prependHistoryRows([], [row])[0].id).toBe('1');
  });
});
