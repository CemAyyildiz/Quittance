import { describe, it, expect } from 'vitest';
import { encodeMuxedAccount, encodeMuxedAccountToAddress } from '@stellar/stellar-sdk';
import { buildStellarPaymentUri } from './stellar-payment-uri';
import { buildSep7PayUri } from '../../backend/src/utils/sep7-params';
import { parseSep7Uri } from './generated/sep7-params';

// The backend builder delegates to the dependency-free SEP-7 parameter builder
// when no signing config is set. Import that module directly so the frontend
// test runner does not need backend-only packages or node_modules.
const buildBackendStellarPaymentUri = (
  destination: string,
  amount: string,
  assetCode = 'XLM',
  memo?: string,
  assetIssuer?: string,
): string => buildSep7PayUri({ destination, amount, assetCode, memo, assetIssuer });

const DESTINATION = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKL';
const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

describe('buildStellarPaymentUri', () => {
  // ── XLM (native asset) ─────────────────────────────────────

  it('builds a minimal XLM payment URI with destination and amount', () => {
    expect(buildStellarPaymentUri(DESTINATION, '10')).toBe(
      `web+stellar:pay?destination=${DESTINATION}&amount=10`,
    );
  });

  it('keeps the scheme and base path as web+stellar:pay', () => {
    const uri = buildStellarPaymentUri(DESTINATION, '1');
    expect(uri.startsWith('web+stellar:pay?')).toBe(true);
  });

  it('omits asset params when assetCode defaults to XLM', () => {
    const uri = buildStellarPaymentUri(DESTINATION, '5');
    expect(uri).not.toContain('asset_code');
    expect(uri).not.toContain('asset_issuer');
  });

  it('omits asset params when assetCode is XLM even if an issuer is passed', () => {
    const uri = buildStellarPaymentUri(DESTINATION, '2', 'XLM', undefined, USDC_ISSUER);
    expect(uri).toBe(`web+stellar:pay?destination=${DESTINATION}&amount=2`);
  });

  it('passes through the explicit XLM assetCode without asset params', () => {
    expect(buildStellarPaymentUri(DESTINATION, '7', 'XLM')).toBe(
      `web+stellar:pay?destination=${DESTINATION}&amount=7`,
    );
  });

  // ── USDC + issuer (non-native asset) ───────────────────────

  it('appends asset_code and asset_issuer for a non-native asset', () => {
    const uri = buildStellarPaymentUri(DESTINATION, '25', 'USDC', undefined, USDC_ISSUER);
    expect(uri).toBe(
      `web+stellar:pay?destination=${DESTINATION}&amount=25&asset_code=USDC&asset_issuer=${USDC_ISSUER}`,
    );
  });

  it('omits asset params when assetCode is non-native but no issuer is provided', () => {
    const uri = buildStellarPaymentUri(DESTINATION, '3', 'USDC');
    expect(uri).toBe(`web+stellar:pay?destination=${DESTINATION}&amount=3`);
    expect(uri).not.toContain('asset_code');
    expect(uri).not.toContain('asset_issuer');
  });

  it('appends asset_code and asset_issuer for lowercase xlm with an issuer', () => {
    const uri = buildStellarPaymentUri(DESTINATION, '4', 'xlm', undefined, USDC_ISSUER);
    expect(uri).toBe(
      `web+stellar:pay?destination=${DESTINATION}&amount=4&asset_code=xlm&asset_issuer=${USDC_ISSUER}`,
    );
  });

  // ── Memo encoding ──────────────────────────────────────────

  it('appends memo and memo_type when a memo is provided', () => {
    const uri = buildStellarPaymentUri(DESTINATION, '1', 'XLM', 'INV-2026');
    expect(uri).toBe(
      `web+stellar:pay?destination=${DESTINATION}&amount=1&memo=INV-2026&memo_type=MEMO_TEXT`,
    );
  });

  it('URL-encodes a memo with spaces', () => {
    const uri = buildStellarPaymentUri(DESTINATION, '1', 'XLM', 'thanks for the coffee');
    expect(uri).toContain('&memo=thanks%20for%20the%20coffee&memo_type=MEMO_TEXT');
  });

  it('URL-encodes a memo with reserved characters', () => {
    const uri = buildStellarPaymentUri(DESTINATION, '1', 'XLM', 'a&b=c?d/e');
    expect(uri).toContain('&memo=a%26b%3Dc%3Fd%2Fe&memo_type=MEMO_TEXT');
  });

  it('URL-encodes a memo with spaces and ampersands exactly once', () => {
    const uri = buildStellarPaymentUri(DESTINATION, '1', 'XLM', 'thanks & regards');
    expect(uri).toContain('&memo=thanks%20%26%20regards&memo_type=MEMO_TEXT');
    expect(uri).not.toContain('%2520');
    expect(uri).not.toContain('%2526');
  });

  it('URL-encodes a memo with non-ASCII characters', () => {
    const uri = buildStellarPaymentUri(DESTINATION, '1', 'XLM', 'café ☕');
    expect(uri).toContain('&memo=caf%C3%A9%20%E2%98%95&memo_type=MEMO_TEXT');
  });

  it('omits memo params when memo is empty', () => {
    const uri = buildStellarPaymentUri(DESTINATION, '1', 'XLM', '');
    expect(uri).toBe(`web+stellar:pay?destination=${DESTINATION}&amount=1`);
  });

  // ── Combined: USDC + issuer + memo ─────────────────────────

  it('builds a full USDC payment URI with issuer and encoded memo', () => {
    const uri = buildStellarPaymentUri(
      DESTINATION,
      '42.5',
      'USDC',
      'order #123',
      USDC_ISSUER,
    );
    expect(uri).toBe(
      `web+stellar:pay?destination=${DESTINATION}&amount=42.5&asset_code=USDC&asset_issuer=${USDC_ISSUER}&memo=order%20%23123&memo_type=MEMO_TEXT`,
    );
  });

  it('round-trips muxed destinations through the shared encoder', () => {
    const muxed = encodeMuxedAccountToAddress(encodeMuxedAccount(USDC_ISSUER, '42'), true);
    const uri = buildStellarPaymentUri(muxed, '3', 'USDC', 'thanks & coffee', USDC_ISSUER);
    expect(uri).toContain(`destination=${muxed}`);
    const parsed = parseSep7Uri(uri);
    expect(parsed.params).toMatchObject({
      destination: muxed,
      amount: '3',
      asset_code: 'USDC',
      asset_issuer: USDC_ISSUER,
      memo: 'thanks & coffee',
      memo_type: 'MEMO_TEXT',
    });
  });

  it('matches the backend builder for every encoding case', () => {
    const muxed = encodeMuxedAccountToAddress(encodeMuxedAccount(USDC_ISSUER, '42'), true);
    const cases: Array<[string, string, string, string | undefined, string | undefined]> = [
      [DESTINATION, '10', 'XLM', undefined, undefined],
      [DESTINATION, '42.5', 'USDC', 'order #123', USDC_ISSUER],
      [muxed, '1.5', 'USDC', 'thanks & coffee', USDC_ISSUER],
      [DESTINATION, '1', 'XLM', 'caf\u00e9 \u2615', undefined],
    ];
    for (const args of cases) {
      expect(buildStellarPaymentUri(...args)).toBe(buildBackendStellarPaymentUri(...args));
    }
  });
});
