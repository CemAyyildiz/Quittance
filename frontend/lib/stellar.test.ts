import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockAdapter } = vi.hoisted(() => ({
  mockAdapter: {
    connect: vi.fn(),
    getAddress: vi.fn(),
    getNetwork: vi.fn(),
    signTransaction: vi.fn(),
  },
}));

vi.mock('./wallet/registry', () => ({
  getActiveWalletAdapter: async () => mockAdapter,
}));

import {
  formatStellarAmount,
  isValidPublicKey,
  checkWalletConnection,
  requestWalletAccess,
  getUserPublicKey,
  buildPaymentTransaction,
  buildPathPaymentTransaction,
  buildFeeBumpPaymentTransaction,
  getWalletNetwork,
  getConfiguredNetwork,
  getNetworkMismatch,
  sendPayment,
  server,
} from './stellar';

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

describe('wallet adapter network checks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('recognizes the exact Testnet passphrase', async () => {
    mockAdapter.getNetwork.mockResolvedValue(StellarSdk.Networks.TESTNET);
    await expect(getWalletNetwork()).resolves.toBe('TESTNET');
  });

  it('recognizes the exact Public passphrase', async () => {
    mockAdapter.getNetwork.mockResolvedValue(StellarSdk.Networks.PUBLIC);
    await expect(getWalletNetwork()).resolves.toBe('PUBLIC');
  });

  it('does not infer a match from an unknown passphrase', async () => {
    mockAdapter.getNetwork.mockResolvedValue('FUTURENET');
    await expect(getWalletNetwork()).resolves.toBe('UNKNOWN');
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

  it('returns true when the adapter provides an address', async () => {
    mockAdapter.getAddress.mockResolvedValue(VALID_KEY);
    const result = await checkWalletConnection();
    expect(result).toBe(true);
    expect(mockAdapter.getAddress).toHaveBeenCalledTimes(1);
  });

  it('returns false when the adapter cannot provide an address', async () => {
    mockAdapter.getAddress.mockRejectedValue(new Error('Wallet not installed'));
    const result = await checkWalletConnection();
    expect(result).toBe(false);
    expect(mockAdapter.getAddress).toHaveBeenCalledTimes(1);
  });
});

describe('requestWalletAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns true when the adapter connects', async () => {
    mockAdapter.connect.mockResolvedValue(VALID_KEY);
    const result = await requestWalletAccess();
    expect(result).toBe(true);
    expect(mockAdapter.connect).toHaveBeenCalledTimes(1);
  });

  it('returns false when the adapter connection is rejected', async () => {
    mockAdapter.connect.mockRejectedValue(new Error('User denied access'));
    const result = await requestWalletAccess();
    expect(result).toBe(false);
  });
});

describe('getUserPublicKey', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the resolved public key from the active adapter', async () => {
    const publicKey = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
    mockAdapter.getAddress.mockResolvedValue(publicKey);
    const result = await getUserPublicKey();
    expect(result).toBe(publicKey);
    expect(mockAdapter.getAddress).toHaveBeenCalledTimes(1);
  });

  it('returns null when the active adapter cannot provide an address', async () => {
    mockAdapter.getAddress.mockRejectedValue(new Error('No account selected'));
    const result = await getUserPublicKey();
    expect(result).toBeNull();
    expect(mockAdapter.getAddress).toHaveBeenCalledTimes(1);
  });
});

describe('fee sponsorship fallback', () => {
  it('submits the payer-signed transaction when the sponsor endpoint declines', async () => {
    const payer = VALID_KEY;
    vi.spyOn(server, 'loadAccount').mockResolvedValue(
      new StellarSdk.Account(payer, '100') as unknown as StellarSdk.Horizon.AccountResponse,
    );
    const submitTransaction = vi.spyOn(server, 'submitTransaction').mockResolvedValue({
      hash: 'submitted-hash',
    } as StellarSdk.Horizon.SubmitTransactionResponse);
    mockAdapter.getAddress.mockResolvedValue(payer);
    mockAdapter.signTransaction.mockImplementation(async (xdr) => xdr);
    const sponsorFetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', sponsorFetch);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(sendPayment(
      'GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V',
      '5',
      'memo-sponsor',
      'XLM',
      undefined,
      { sponsorInvoiceId: 'inv-123' },
    )).resolves.toBe('submitted-hash');

    expect(sponsorFetch).toHaveBeenCalledWith(
      expect.stringContaining('/invoices/inv-123/sponsor-fee'),
      expect.objectContaining({ method: 'POST' }),
    );
    expect(submitTransaction).toHaveBeenCalledOnce();
    expect(submitTransaction.mock.calls[0][0]).toBeInstanceOf(StellarSdk.Transaction);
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
