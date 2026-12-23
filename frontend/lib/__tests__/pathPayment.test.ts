import { describe, expect, it } from 'vitest';
import { Asset, Keypair } from '@stellar/stellar-sdk';
import { isPathQuoteFailure, isQuoteStale, pathSendMax, selectPathQuotes } from '../pathPayment';

const issuer = Keypair.random().publicKey();
const destination = new Asset('USDC', issuer);
const payer = Keypair.random().publicKey();
const native = { asset_type: 'native' as const };
const quote = { ...native, source_asset_type: 'native', source_amount: '6', destination_amount: '5', path: [] };
const base = {
  payer, destination, amount: '5.0000000', fee: 100n, baseReserve: 5_000_000n, now: 40,
  account: { subentry_count: 0, balances: [{ ...native, balance: '10' }] },
};

describe('strict-receive quotes', () => {
  it('chooses the cheapest quote per asset and skips offers exceeding spendable funds', () => {
    const [result] = selectPathQuotes({
      ...base,
      records: [quote, { ...quote, source_amount: '5.99' }, { ...quote, source_amount: '9.5' }],
    });
    expect(result.sourceAmount).toBe('5.99');
    expect(result.available).toBe(89_999_900n);
    expect(result.source.isNative()).toBe(true);
    expect(isQuoteStale(result, 20_039)).toBe(false);
    expect(isQuoteStale(result, 20_040)).toBe(true);
  });

  it('hides path alternatives if the exact invoice asset is already spendable', () => {
    expect(selectPathQuotes({
      ...base, records: [quote], account: { ...base.account, balances: [
        ...base.account.balances,
        { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: issuer, balance: '6' },
      ] },
    })).toEqual([]);
  });

  it('uses exact stroops and a bounded slippage percentage', () => {
    expect(pathSendMax('5.0000001', 50)).toBe('5.0250002');
    expect(pathSendMax('1.2345678', 0)).toBe('1.2345678');
    expect(() => pathSendMax('1', 251)).toThrow('slippage');
    expect(() => pathSendMax('922337203685.4775807', 250)).toThrow('amount limit');
  });

  it('identifies quote failures that can be retried with updated offers', () => {
    const error = (code: string) => ({ response: { data: { extras: { result_codes: { operations: [code] } } } } });
    expect(isPathQuoteFailure(error('op_over_source_max'))).toBe(true);
    expect(isPathQuoteFailure(error('op_too_few_offers'))).toBe(true);
    expect(isPathQuoteFailure(error('op_underfunded'))).toBe(false);
  });
});
