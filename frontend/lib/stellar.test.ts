import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock freighter-api — it targets a browser extension and is not
// available in the Vitest Node environment.  The mock only needs to
// cover the top-level named imports that stellar.ts re-exports.
vi.mock('@stellar/freighter-api', () => ({
  isConnected: vi.fn(),
  getPublicKey: vi.fn(),
  signTransaction: vi.fn(),
  isAllowed: vi.fn(),
  setAllowed: vi.fn(),
  getNetworkDetails: vi.fn(),
}));

import {
  formatStellarAmount,
  verifySponsoredTrustlineEnvelope,
  NETWORK_PASSPHRASE,
  isValidPublicKey,
  checkWalletConnection,
  isWalletAllowed,
  requestWalletAccess,
  getUserPublicKey,
  buildPaymentTransaction,
  buildPathPaymentTransaction,
  buildFeeBumpPaymentTransaction,
  buildPayment,
  signPayment,
  submitPayment,
  confirmPayment,
  speedUpPendingPayment,
  sendPayment,
  hasEnoughXlmForFee,
  computeRequiredReserveXlm,
  loadPendingPayment,
  clearPendingPayment,
  PaymentPipelineError,
  getWalletNetwork,
  getConfiguredNetwork,
  getNetworkMismatch,
  type HorizonLikeServer,
} from './stellar';
import { invalidateFeeStatsCache } from './feeStats';

import {
  isConnected,
  getPublicKey,
  signTransaction,
  isAllowed,
  setAllowed,
  getNetworkDetails,
} from '@stellar/freighter-api';
import * as StellarSdk from '@stellar/stellar-sdk';

// A well-known, valid Stellar Ed25519 public key (56 chars, starts with G,
// base32-encoded payload).  This is the same key used in publicKeyValidate.test.ts
// and is safe to hardcode — it is not a secret key.
const VALID_KEY = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

describe('isValidPublicKey (Stellar SDK wrapper)', () => {
  // ── valid cases ──────────────────────────────────────────────────

  it('returns true for a valid 56-character G-address', () => {
    expect(isValidPublicKey(VALID_KEY)).toBe(true);
  });

  it('returns true for a second valid key', () => {
    expect(isValidPublicKey('GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V')).toBe(true);
  });

  // ── invalid: short / long / malformed ────────────────────────────

  it('returns false for a string shorter than 56 characters', () => {
    expect(isValidPublicKey(VALID_KEY.slice(0, 30))).toBe(false);
  });

  it('returns false for a string longer than 56 characters', () => {
    expect(isValidPublicKey(VALID_KEY + 'A')).toBe(false);
  });

  it('returns false for an empty string', () => {
    expect(isValidPublicKey('')).toBe(false);
  });

  it('returns false when the key does not start with G', () => {
    // Replace leading G with A — still 56 chars, still base32-ish, but wrong prefix.
    expect(isValidPublicKey('A' + VALID_KEY.slice(1))).toBe(false);
  });

  it('returns false when the key contains invalid base32 characters', () => {
    // '0', '1', '8', '9' are not in the Stellar base32 alphabet.
    expect(isValidPublicKey('G' + '0'.repeat(55))).toBe(false);
    expect(isValidPublicKey('G' + '1'.repeat(55))).toBe(false);
    expect(isValidPublicKey('G' + '8'.repeat(55))).toBe(false);
    expect(isValidPublicKey('G' + '9'.repeat(55))).toBe(false);
  });

  it('returns false for a completely arbitrary string', () => {
    expect(isValidPublicKey('not-a-stellar-key')).toBe(false);
  });

  it('returns false for whitespace-only input', () => {
    expect(isValidPublicKey(' '.repeat(56))).toBe(false);
  });
});

describe('formatStellarAmount', () => {
  it('strips trailing zeros from a whole-number amount', () => {
    expect(formatStellarAmount('100.0000000')).toBe('100');
  });

  it('strips trailing zeros while keeping significant decimals', () => {
    expect(formatStellarAmount('100.5000000')).toBe('100.5');
  });

  it('strips trailing zeros from a small fractional amount', () => {
    expect(formatStellarAmount('10.1000000')).toBe('10.1');
  });

  it('formats a zero amount without trailing zeros', () => {
    expect(formatStellarAmount('0.0000000')).toBe('0');
  });

  it('passes through an amount with no trailing zeros unchanged', () => {
    expect(formatStellarAmount('42.1234567')).toBe('42.1234567');
  });

  it('accepts a numeric input, not just a string', () => {
    expect(formatStellarAmount(7)).toBe('7');
  });

  it('formats an integer XLM amount', () => {
    expect(formatStellarAmount('1000')).toBe('1000');
  });
});

describe('Freighter network checks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('recognizes the exact Testnet passphrase', async () => {
    (getNetworkDetails as any).mockResolvedValue({
      networkPassphrase: StellarSdk.Networks.TESTNET,
    });
    await expect(getWalletNetwork()).resolves.toBe('TESTNET');
  });

  it('recognizes the exact Public passphrase', async () => {
    (getNetworkDetails as any).mockResolvedValue({
      networkPassphrase: StellarSdk.Networks.PUBLIC,
    });
    await expect(getWalletNetwork()).resolves.toBe('PUBLIC');
  });

  it('does not infer a match from an unknown passphrase', async () => {
    (getNetworkDetails as any).mockResolvedValue({
      networkPassphrase: 'FUTURENET',
    });
    await expect(getWalletNetwork()).resolves.toBe('UNKNOWN');
  });

  it('isWalletAllowed reports allowance without prompting', async () => {
    (isAllowed as any).mockResolvedValue(true);
    await expect(isWalletAllowed()).resolves.toBe(true);
    expect(setAllowed).not.toHaveBeenCalled();

    (isAllowed as any).mockResolvedValue(false);
    await expect(isWalletAllowed()).resolves.toBe(false);

    (isAllowed as any).mockRejectedValue(new Error('locked'));
    await expect(isWalletAllowed()).resolves.toBe(false);
  });

  it('detects mismatch and clears it for the expected network', () => {
    vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'TESTNET');
    expect(getNetworkMismatch('PUBLIC', getConfiguredNetwork())).toBe(true);
    expect(getNetworkMismatch('TESTNET', getConfiguredNetwork())).toBe(false);
  });
});

describe('checkWalletConnection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns true when isConnected resolves true', async () => {
    (isConnected as any).mockResolvedValue(true);
    const result = await checkWalletConnection();
    expect(result).toBe(true);
    expect(isConnected).toHaveBeenCalledTimes(1);
  });

  it('returns false when isConnected throws', async () => {
    (isConnected as any).mockRejectedValue(new Error('Wallet not installed'));
    const result = await checkWalletConnection();
    expect(result).toBe(false);
    expect(isConnected).toHaveBeenCalledTimes(1);
  });
});

describe('requestWalletAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns true when setAllowed and isAllowed succeed', async () => {
    (setAllowed as any).mockResolvedValue(undefined);
    (isAllowed as any).mockResolvedValue(true);
    const result = await requestWalletAccess();
    expect(result).toBe(true);
    expect(setAllowed).toHaveBeenCalledTimes(1);
    expect(isAllowed).toHaveBeenCalledTimes(1);
  });

  it('returns false when setAllowed throws', async () => {
    (setAllowed as any).mockRejectedValue(new Error('User denied access'));
    const result = await requestWalletAccess();
    expect(result).toBe(false);
    expect(setAllowed).toHaveBeenCalledTimes(1);
  });

  it('returns false when isAllowed throws', async () => {
    (setAllowed as any).mockResolvedValue(undefined);
    (isAllowed as any).mockRejectedValue(new Error('Permission check failed'));
    const result = await requestWalletAccess();
    expect(result).toBe(false);
    expect(setAllowed).toHaveBeenCalledTimes(1);
    expect(isAllowed).toHaveBeenCalledTimes(1);
  });
});

describe('getUserPublicKey', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the resolved public key when getPublicKey succeeds', async () => {
    const publicKey = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
    (getPublicKey as any).mockResolvedValue(publicKey);
    const result = await getUserPublicKey();
    expect(result).toBe(publicKey);
    expect(getPublicKey).toHaveBeenCalledTimes(1);
  });

  it('returns null when getPublicKey throws', async () => {
    (getPublicKey as any).mockRejectedValue(new Error('No account selected'));
    const result = await getUserPublicKey();
    expect(result).toBeNull();
    expect(getPublicKey).toHaveBeenCalledTimes(1);
  });
});

describe('buildPaymentTransaction', () => {
  const payer = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const destination = 'GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V';
  const usdcIssuer = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

  const makeAccount = (balances: any[]) =>
    ({
      accountId: () => payer,
      sequenceNumber: () => '100',
      incrementSequenceNumber: () => {},
      balances,
    }) as unknown as StellarSdk.Horizon.AccountResponse;

  it('adds changeTrust before payment when the exact trustline is missing', () => {
    const tx = buildPaymentTransaction(
      makeAccount([]),
      destination,
      '10',
      'memo-482',
      'USDC',
      usdcIssuer,
    );

    expect(tx.operations).toHaveLength(2);
    expect(tx.operations[0]).toMatchObject({ type: 'changeTrust' });
    expect(tx.operations[1]).toMatchObject({
      type: 'payment',
      destination,
      amount: '10.0000000',
    });
    expect(tx.memo.value).toBe('memo-482');
  });

  it('does not count a same-code trustline for a different issuer', () => {
    const tx = buildPaymentTransaction(
      makeAccount([
        {
          asset_type: 'credit_alphanum4',
          asset_code: 'USDC',
          asset_issuer: 'GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V',
        },
      ]),
      destination,
      '10',
      'memo-482',
      'USDC',
      usdcIssuer,
    );

    expect(tx.operations).toHaveLength(2);
    expect(tx.operations[0].type).toBe('changeTrust');
  });

  it('adds only payment when the exact trustline exists', () => {
    const tx = buildPaymentTransaction(
      makeAccount([
        {
          asset_type: 'credit_alphanum4',
          asset_code: 'USDC',
          asset_issuer: usdcIssuer,
          balance: '50',
        },
      ]),
      destination,
      '10',
      'memo-482',
      'USDC',
      usdcIssuer,
    );

    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0]).toMatchObject({
      type: 'payment',
      destination,
      amount: '10.0000000',
    });
  });

  it('never adds changeTrust for native XLM', () => {
    const tx = buildPaymentTransaction(makeAccount([]), destination, '5', 'native-memo', 'XLM');

    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0].type).toBe('payment');
  });

  it('builds a fee bump whose fee source is separate from the inner payer', () => {
    const inner = buildPaymentTransaction(makeAccount([]), destination, '5', 'fee-memo', 'XLM');
    const feeBump = buildFeeBumpPaymentTransaction(inner, destination);

    expect(feeBump.feeSource).toBe(destination);
    expect(feeBump.innerTransaction.source).toBe(payer);
    expect(String(feeBump.innerTransaction.memo.value)).toBe('fee-memo');
    expect(feeBump.innerTransaction.operations).toHaveLength(1);
    expect(feeBump.innerTransaction.operations[0].type).toBe('payment');
  });

  it('allows the inner source and fee source to be the same account', () => {
    const inner = buildPaymentTransaction(makeAccount([]), destination, '5', 'same-account', 'XLM');
    const feeBump = buildFeeBumpPaymentTransaction(inner, payer);

    expect(feeBump.feeSource).toBe(payer);
    expect(feeBump.innerTransaction.source).toBe(payer);
  });
});

describe('buildPaymentTransaction time bounds', () => {
  const makeAccount = () =>
    new StellarSdk.Account(VALID_KEY, '1') as unknown as StellarSdk.Horizon.AccountResponse;

  it('sets maxTime to the given invoice expiry in unix seconds', () => {
    const maxTime = Math.floor(Date.now() / 1000) + 3600;
    const tx = buildPaymentTransaction(makeAccount(), VALID_KEY, '1', 'memo', 'XLM', undefined, maxTime);
    expect(tx.timeBounds).toEqual({ minTime: '0', maxTime: String(maxTime) });
  });

  it('keeps the short default window when no expiry is given', () => {
    const tx = buildPaymentTransaction(makeAccount(), VALID_KEY, '1', 'memo');
    const max = Number(tx.timeBounds?.maxTime);
    expect(max).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(max).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 181);
  });
});


it('builds one strict-receive operation with exact delivery, bounded spend and invoice expiry', () => {
  const payer = StellarSdk.Keypair.random().publicKey();
  const account = new StellarSdk.Account(payer, '10') as unknown as StellarSdk.Horizon.AccountResponse;
  const destination = new StellarSdk.Asset('USDC', VALID_KEY);
  const maxTime = Math.floor(Date.now() / 1000) + 40;
  const tx = buildPathPaymentTransaction(account, VALID_KEY, '5', 'invoice', {
    payer, source: StellarSdk.Asset.native(), destination, sourceAmount: '6',
    destinationAmount: '5', path: [], quotedAt: Date.now(), available: 100_000_000n,
  }, 50, maxTime);
  expect(tx.operations).toHaveLength(1);
  expect(tx.operations[0]).toMatchObject({
    type: 'pathPaymentStrictReceive', destination: VALID_KEY, destAmount: '5.0000000',
    sendMax: '6.0300000',
  });
  expect(tx.memo.value?.toString()).toBe('invoice');
  expect(tx.timeBounds?.maxTime).toBe(String(maxTime));
});

describe('sponsored trustline envelope validation', () => {
  it('accepts the exact signed three-operation envelope and rejects a different asset or hash', () => {
    const payer = StellarSdk.Keypair.random();
    const sponsor = StellarSdk.Keypair.random();
    const issuer = StellarSdk.Keypair.random().publicKey();
    const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(payer.publicKey(), '10'), {
      fee: StellarSdk.BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(StellarSdk.Operation.beginSponsoringFutureReserves({
        source: sponsor.publicKey(), sponsoredId: payer.publicKey(),
      }))
      .addOperation(StellarSdk.Operation.changeTrust({ asset: new StellarSdk.Asset('USDC', issuer) }))
      .addOperation(StellarSdk.Operation.endSponsoringFutureReserves({}))
      .setTimeout(120)
      .build();
    tx.sign(sponsor);
    const verify = (hash: string, code = 'USDC') => verifySponsoredTrustlineEnvelope(
      tx.toXDR(), hash, sponsor.publicKey(), payer.publicKey(), code, issuer,
    );
    expect(verify(tx.hash().toString('hex')).transaction.source).toBe(payer.publicKey());
    expect(() => verify(tx.hash().toString('hex'), 'EURC')).toThrow(/match this trustline/);
    expect(() => verify('a'.repeat(64))).toThrow(/Invalid sponsorship envelope/);
  });
});

// ---------------------------------------------------------------------------
// Issue #1239 (staged payment pipeline + hash recovery) & Issue #1240 (fees)
// ---------------------------------------------------------------------------

describe('staged payment pipeline & hash recovery (#1239) and live fees (#1240)', () => {
  const payerKp = StellarSdk.Keypair.random();
  const destKp = StellarSdk.Keypair.random();
  const feeSourceKp = StellarSdk.Keypair.random();
  const usdcIssuer = StellarSdk.Keypair.random().publicKey();

  const makeMockAccount = (sequence = '100', balances: any[] = [{ asset_type: 'native', balance: '50.0000000' }]) =>
    ({
      accountId: () => payerKp.publicKey(),
      sequenceNumber: () => sequence,
      incrementSequenceNumber: () => {},
      subentry_count: balances.length - 1,
      num_sponsoring: 0,
      num_sponsored: 0,
      balances,
    }) as unknown as StellarSdk.Horizon.AccountResponse;

  const signWithKeypair = (kp: StellarSdk.Keypair) => async (xdr: string) => {
    const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
    tx.sign(kp);
    return tx.toXDR();
  };

  const makeMockHorizon = (overrides: {
    loadAccount?: HorizonLikeServer['loadAccount'];
    submitTransaction?: HorizonLikeServer['submitTransaction'];
    getTransaction?: (_hash: string) => Promise<any>;
    feeStats?: () => Promise<any>;
  } = {}): HorizonLikeServer => ({
    loadAccount: overrides.loadAccount ?? vi.fn().mockResolvedValue(makeMockAccount('100')),
    submitTransaction: overrides.submitTransaction ?? vi.fn().mockResolvedValue({ hash: 'a'.repeat(64), successful: true }),
    transactions: () => ({
      transaction: (hash: string) => ({
        call: () => (overrides.getTransaction ? overrides.getTransaction(hash) : Promise.reject({ response: { status: 404 } })),
      }),
    }),
    feeStats:
      overrides.feeStats ??
      vi.fn().mockResolvedValue({
        last_ledger_base_fee: '100',
        fee_charged: { p10: '200', p50: '500', mode: '400', p90: '1500' },
      }),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    invalidateFeeStatsCache();
    (isConnected as any).mockResolvedValue(true);
    (getPublicKey as any).mockResolvedValue(payerKp.publicKey());
    (signTransaction as any).mockImplementation(signWithKeypair(payerKp));
    if (typeof window !== 'undefined') {
      window.sessionStorage.clear();
      window.localStorage.clear();
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prices 1-op and 2-op (with changeTrust) payments from live fee stats and computes valid fee bumps', async () => {
    const horizonOneOp = makeMockHorizon();
    const builtOneOp = await buildPayment({
      destination: destKp.publicKey(),
      amount: '10',
      memo: 'FEE-1OP',
      assetCode: 'XLM',
      feeTier: 'typical',
      horizonServer: horizonOneOp,
    });
    expect(builtOneOp.ok).toBe(true);
    if (!builtOneOp.ok) return;
    expect(builtOneOp.value.operationCount).toBe(1);
    expect(builtOneOp.value.feePerOpStroops).toBe(500);
    expect(builtOneOp.value.totalFeeStroops).toBe(500);
    expect(builtOneOp.value.transaction.fee).toBe('500');

    // Missing USDC trustline -> adds changeTrust + payment (2 operations => 2 * 500 = 1000)
    const horizonTwoOp = makeMockHorizon({
      loadAccount: vi.fn().mockResolvedValue(makeMockAccount('101', [{ asset_type: 'native', balance: '50.0000000' }])),
    });
    const builtTwoOp = await buildPayment({
      destination: destKp.publicKey(),
      amount: '10',
      memo: 'FEE-2OP',
      assetCode: 'USDC',
      assetIssuer: usdcIssuer,
      feeTier: 'typical',
      horizonServer: horizonTwoOp,
    });
    expect(builtTwoOp.ok).toBe(true);
    if (!builtTwoOp.ok) return;
    expect(builtTwoOp.value.operationCount).toBe(2);
    expect(builtTwoOp.value.totalFeeStroops).toBe(1000);
    expect(builtTwoOp.value.transaction.fee).toBe('1000');

    // Fee bump wrapping 2-op inner tx with target 1500/op -> total fee 1500 * (2 + 1) = 4500
    const bump = buildFeeBumpPaymentTransaction(builtTwoOp.value.transaction, feeSourceKp.publicKey(), 1500);
    expect(bump.fee).toBe('4500');

    // Fee bump cannot drop below inner per-op rate (500/op * 3 = 1500)
    const bumpLowTarget = buildFeeBumpPaymentTransaction(builtTwoOp.value.transaction, feeSourceKp.publicKey(), 100);
    expect(bumpLowTarget.fee).toBe('1500');
  });

  it('checks XLM balance against chosen total fee plus reserve needed for a new trustline', () => {
    const account = makeMockAccount('10', [{ asset_type: 'native', balance: '1.2000000' }]);
    // Base account needs 2 * 0.5 = 1.0 XLM; adding a trustline needs 3 * 0.5 = 1.5 XLM
    const reserveWithoutTrust = computeRequiredReserveXlm(account, { addingTrustline: false });
    const reserveWithTrust = computeRequiredReserveXlm(account, { addingTrustline: true });
    expect(reserveWithoutTrust).toBe(1);
    expect(reserveWithTrust).toBe(1.5);

    // 1.2 XLM covers 1.0 reserve + 0.0005 fee, but NOT 1.5 reserve + 0.0005 fee
    expect(hasEnoughXlmForFee('1.2', { totalFeeStroops: 5_000, requiredReserveXlm: reserveWithoutTrust })).toBe(true);
    expect(hasEnoughXlmForFee('1.2', { totalFeeStroops: 5_000, requiredReserveXlm: reserveWithTrust })).toBe(false);
  });

  it('recovers from Horizon 504 SubmitTimeout by resubmitting the same signed envelope and finding it by hash', async () => {
    const invoiceId = 'inv-timeout-found';
    let lookupCalls = 0;
    let submitCalls = 0;
    let capturedHash = '';

    const horizon = makeMockHorizon({
      submitTransaction: vi.fn().mockImplementation(async (tx) => {
        submitCalls += 1;
        capturedHash = tx.hash().toString('hex');
        if (submitCalls === 1) {
          throw Object.assign(new Error('Gateway Timeout'), { response: { status: 504 } });
        }
        // Second submit (inside confirmPayment) returns tx_bad_seq because the first actually landed!
        throw {
          response: {
            status: 400,
            data: { extras: { result_codes: { transaction: 'tx_bad_seq' } } },
          },
        };
      }),
      getTransaction: vi.fn().mockImplementation(async (hash) => {
        lookupCalls += 1;
        // First lookup before resubmit is 404; second lookup right after tx_bad_seq finds the landed tx!
        if (lookupCalls === 1) {
          throw { response: { status: 404 } };
        }
        return { hash, successful: true };
      }),
    });

    const hash = await sendPayment(
      destKp.publicKey(),
      '10',
      'TIMEOUT-FOUND',
      'XLM',
      undefined,
      {
        invoiceId,
        maxTime: Math.floor(Date.now() / 1000) + 300,
        horizonServer: horizon,
        pollIntervalMs: 1,
        sleep: async () => {},
      },
    );

    expect(hash).toBe(capturedHash);
    expect(signTransaction).toHaveBeenCalledTimes(1); // No second wallet prompt!
    expect(submitCalls).toBe(2);
    expect(lookupCalls).toBe(2);
    clearPendingPayment(invoiceId);
  });

  it('returns Expired after SubmitTimeout when the time bound passes without landing', async () => {
    let clockMs = 1_700_000_000_000;
    const maxTime = Math.floor(clockMs / 1000) + 10;
    const horizon = makeMockHorizon({
      submitTransaction: vi.fn().mockRejectedValue(
        Object.assign(new Error('Gateway Timeout'), { response: { status: 504 } }),
      ),
      getTransaction: vi.fn().mockRejectedValue({ response: { status: 404 } }),
    });

    const built = await buildPayment({
      destination: destKp.publicKey(),
      amount: '5',
      memo: 'TIMEOUT-EXP',
      maxTime,
      horizonServer: horizon,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const signed = await signPayment(built.value, { invoiceId: 'inv-exp' });
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;

    const submitted = await submitPayment(signed.value, { horizonServer: horizon });
    expect(submitted.ok).toBe(false);
    if (submitted.ok) return;
    expect(submitted.error.kind).toBe('SubmitTimeout');

    const confirmed = await confirmPayment(signed.value, {
      horizonServer: horizon,
      resubmitOnMissing: true,
      pollIntervalMs: 1,
      now: () => clockMs,
      sleep: async () => {
        clockMs += 15_000; // Advance past maxTime
      },
    });
    expect(confirmed.ok).toBe(false);
    if (confirmed.ok) return;
    expect(confirmed.error.kind).toBe('Expired');
    expect(confirmed.error.horizonCode).toBe('tx_too_late');
  });

  it('automatically rebuilds once with a fresh sequence number and second wallet prompt on tx_bad_seq', async () => {
    let loadCalls = 0;
    let submitCalls = 0;
    const onBadSequenceRebuild = vi.fn();

    const horizon = makeMockHorizon({
      loadAccount: vi.fn().mockImplementation(async () => {
        loadCalls += 1;
        return makeMockAccount(loadCalls === 1 ? '100' : '101');
      }),
      submitTransaction: vi.fn().mockImplementation(async (tx) => {
        submitCalls += 1;
        if (submitCalls === 1) {
          throw {
            response: {
              status: 400,
              data: { extras: { result_codes: { transaction: 'tx_bad_seq' } } },
            },
          };
        }
        return { hash: tx.hash().toString('hex'), successful: true };
      }),
      getTransaction: vi.fn().mockRejectedValue({ response: { status: 404 } }),
    });

    const hash = await sendPayment(destKp.publicKey(), '5', 'BAD-SEQ', 'XLM', undefined, {
      horizonServer: horizon,
      onBadSequenceRebuild,
    });

    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(loadCalls).toBe(2);
    expect(submitCalls).toBe(2);
    expect(signTransaction).toHaveBeenCalledTimes(2);
    expect(onBadSequenceRebuild).toHaveBeenCalledTimes(1);
  });

  it('produces each typed error kind through the stages and maps every Horizon code via horizonErrorMap', async () => {
    // 1. AccountNotFunded
    const unfundedRes = await buildPayment({
      destination: destKp.publicKey(),
      amount: '5',
      memo: 'M1',
      horizonServer: makeMockHorizon({
        loadAccount: vi.fn().mockRejectedValue({ response: { status: 404 } }),
      }),
    });
    expect(unfundedRes.ok).toBe(false);
    if (!unfundedRes.ok) expect(unfundedRes.error.kind).toBe('AccountNotFunded');

    // 2. WalletRejected (and nothing persisted)
    const built = await buildPayment({
      destination: destKp.publicKey(),
      amount: '5',
      memo: 'M2',
      horizonServer: makeMockHorizon(),
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const rejected = await signPayment(built.value, {
      invoiceId: 'inv-rejected',
      signTransactionFn: vi.fn().mockRejectedValue(new Error('User declined access')),
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.kind).toBe('WalletRejected');
    expect(loadPendingPayment('inv-rejected')).toBeNull();

    // Sign cleanly for submit error classification checks
    const signed = await signPayment(built.value);
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;

    const cases: Array<[string, string]> = [
      ['op_underfunded', 'Underfunded'],
      ['op_no_trust', 'NoTrust'],
      ['tx_bad_seq', 'BadSequence'],
      ['tx_too_late', 'Expired'],
      ['tx_insufficient_fee', 'InsufficientFee'],
    ];
    for (const [code, expectedKind] of cases) {
      const isOp = code.startsWith('op_');
      const res = await submitPayment(signed.value, {
        horizonServer: makeMockHorizon({
          submitTransaction: vi.fn().mockRejectedValue({
            response: {
              status: 400,
              data: {
                extras: {
                  result_codes: isOp
                    ? { transaction: 'tx_failed', operations: [code] }
                    : { transaction: code },
                },
              },
            },
          }),
        }),
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.kind).toBe(expectedKind);
        expect(res.error.horizonCode).toBe(code);
      }
    }

    // NetworkError
    const netRes = await submitPayment(signed.value, {
      horizonServer: makeMockHorizon({
        submitTransaction: vi.fn().mockRejectedValue(new Error('Failed to fetch')),
      }),
    });
    expect(netRes.ok).toBe(false);
    if (!netRes.ok) expect(netRes.error.kind).toBe('NetworkError');
  });

  it('tracks the outer hash for fee-bumped payments and works when speed-up uses the same account', async () => {
    const horizon = makeMockHorizon();
    const built = await buildPayment({
      destination: destKp.publicKey(),
      amount: '5',
      memo: 'BUMP-HASH',
      feePerOpStroops: 100,
      horizonServer: horizon,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    // Sign with a manual fee source -> outer hash differs from inner hash
    const signed = await signPayment(built.value, {
      invoiceId: 'inv-bump',
      feeSource: feeSourceKp.publicKey(),
      signTransactionFn: async (xdr, opts) => {
        const kp = opts.accountToSign === feeSourceKp.publicKey() ? feeSourceKp : payerKp;
        return signWithKeypair(kp)(xdr);
      },
    });
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;
    expect(signed.value.isFeeBump).toBe(true);
    const innerTx = StellarSdk.TransactionBuilder.fromXDR(signed.value.innerSignedXdr, NETWORK_PASSPHRASE);
    expect(signed.value.txHash).not.toBe(innerTx.hash().toString('hex'));

    // Speed-up fee bump signed by the SAME account as the inner transaction
    const speedUpHorizon = makeMockHorizon({
      submitTransaction: vi.fn().mockImplementation(async (tx) => ({
        hash: tx.hash().toString('hex'),
        successful: true,
      })),
    });
    const sped = await speedUpPendingPayment(
      {
        invoiceId: 'inv-speedup',
        txHash: innerTx.hash().toString('hex'),
        signedXdr: signed.value.innerSignedXdr,
        innerSignedXdr: signed.value.innerSignedXdr,
        maxTime: signed.value.maxTime,
        feePerOpStroops: 100,
        operationCount: 1,
        isFeeBump: false,
        createdAt: Date.now() - 30_000,
      },
      {
        targetFeePerOpStroops: 1000,
        horizonServer: speedUpHorizon,
        signTransactionFn: signWithKeypair(payerKp),
      },
    );
    expect(sped.ok).toBe(true);
    if (!sped.ok) return;
    expect(sped.value.updatedRecord.isFeeBump).toBe(true);
    expect(sped.value.updatedRecord.feePerOpStroops).toBe(1000);
    expect(sped.value.txHash).not.toBe(innerTx.hash().toString('hex'));
  });

  it('throws typed PaymentPipelineError when sendPayment hits a definitive Horizon failure', async () => {
    const horizon = makeMockHorizon({
      submitTransaction: vi.fn().mockRejectedValue({
        response: {
          status: 400,
          data: { extras: { result_codes: { transaction: 'tx_insufficient_fee' } } },
        },
      }),
    });

    await expect(
      sendPayment(destKp.publicKey(), '5', 'LOW-FEE', 'XLM', undefined, { horizonServer: horizon }),
    ).rejects.toMatchObject({
      name: 'PaymentPipelineError',
      kind: 'InsufficientFee',
      horizonCode: 'tx_insufficient_fee',
    });
    expect(PaymentPipelineError).toBeDefined();
  });
});
