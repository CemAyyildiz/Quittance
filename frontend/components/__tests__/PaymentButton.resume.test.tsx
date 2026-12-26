import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import PaymentButton from '../PaymentButton';
import {
  clearPendingPayment,
  loadPendingPayment,
  savePendingPayment,
} from '@/lib/pendingPayment';
import { resetWalletStoreForTests } from '@/lib/store';

const {
  mockSendPayment,
  mockConfirmPayment,
  mockVerify,
  mockGetWalletNetwork,
  mockToast,
} = vi.hoisted(() => ({
  mockSendPayment: vi.fn(),
  mockConfirmPayment: vi.fn(),
  mockVerify: vi.fn(),
  mockGetWalletNetwork: vi.fn(),
  mockToast: {
    error: vi.fn(),
    loading: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/lib/stellar', () => ({
  sendPayment: mockSendPayment,
  confirmPayment: mockConfirmPayment,
  speedUpPendingPayment: vi.fn(),
  checkAssetReadiness: vi.fn().mockResolvedValue('ok'),
  getTrustlineReserveRisk: vi.fn(),
  openSponsoredTrustline: vi.fn(),
  checkWalletConnection: vi.fn().mockResolvedValue(true),
  isWalletAllowed: vi.fn().mockResolvedValue(true),
  requestWalletAccess: vi.fn().mockResolvedValue(true),
  getUserPublicKey: vi.fn().mockResolvedValue('GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V'),
  getAccountBalance: vi.fn().mockResolvedValue([{ assetCode: 'XLM', balance: '10' }]),
  getPaymentPathQuotes: vi.fn().mockResolvedValue([]),
  requestFriendbotFunding: vi.fn(),
  isValidPublicKey: vi.fn().mockReturnValue(true),
  getWalletNetwork: mockGetWalletNetwork,
  getConfiguredNetwork: () => 'TESTNET',
  isTestnetNetwork: () => true,
  getNetworkMismatch: () => false,
  hasEnoughXlmForFee: () => true,
}));

vi.mock('@/lib/api', () => ({
  requestTrustlineSponsorship: vi.fn(),
  confirmTrustlineSponsorship: vi.fn(),
  requestFeeSponsorship: vi.fn(),
  invoiceApi: {
    verify: mockVerify,
  },
}));

vi.mock('@/lib/feeStats', async () => {
  const actual = await vi.importActual<typeof import('@/lib/feeStats')>('@/lib/feeStats');
  return {
    ...actual,
    getFeeStats: vi.fn().mockResolvedValue({
      bids: { low: 100, typical: 500, high: 1500 },
      isFallback: false,
      fetchedAt: Date.now(),
      maxFeeStroops: 100_000,
    }),
  };
});

vi.mock('sonner', () => ({
  toast: mockToast,
}));

const DESTINATION = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const PENDING_HASH = 'c'.repeat(64);
const INVOICE_ID = 'inv-resume-1239';

describe('PaymentButton resume-after-reload (#1239)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWalletStoreForTests();
    window.sessionStorage.clear();
    window.localStorage.clear();
    mockGetWalletNetwork.mockResolvedValue('TESTNET');
    mockVerify.mockResolvedValue({ data: { status: 'PAID' } });
  });

  afterEach(() => {
    cleanup();
    clearPendingPayment(INVOICE_ID);
  });

  it('resumes a persisted pending payment at confirm then verify with no second wallet prompt and clears storage', async () => {
    savePendingPayment({
      invoiceId: INVOICE_ID,
      txHash: PENDING_HASH,
      signedXdr: 'AAAA_SIGNED_XDR',
      innerSignedXdr: 'AAAA_SIGNED_XDR',
      maxTime: Math.floor(Date.now() / 1000) + 600,
      feePerOpStroops: 500,
      operationCount: 1,
      isFeeBump: false,
      createdAt: Date.now() - 2_000,
    });

    mockConfirmPayment.mockResolvedValue({
      ok: true,
      value: { txHash: PENDING_HASH, transaction: { successful: true } },
    });

    const onSuccess = vi.fn();
    render(
      <PaymentButton
        destination={DESTINATION}
        amount="25"
        memo="QT-RESUME"
        invoiceId={INVOICE_ID}
        onSuccess={onSuccess}
      />,
    );

    await waitFor(() =>
      expect(mockConfirmPayment).toHaveBeenCalledWith(
        expect.objectContaining({ invoiceId: INVOICE_ID, txHash: PENDING_HASH }),
        expect.objectContaining({ resubmitOnMissing: true }),
      ),
    );
    await waitFor(() =>
      expect(mockVerify).toHaveBeenCalledWith(INVOICE_ID, PENDING_HASH, {
        payerName: undefined,
        payerEmail: undefined,
        submittedAt: expect.any(Number),
      }),
    );

    expect(mockSendPayment).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledWith(PENDING_HASH);
    expect(loadPendingPayment(INVOICE_ID)).toBeNull();
  });

  it('clears persisted pending payment when the resumed transaction expires', async () => {
    savePendingPayment({
      invoiceId: INVOICE_ID,
      txHash: PENDING_HASH,
      signedXdr: 'AAAA_EXPIRED_XDR',
      maxTime: Math.floor(Date.now() / 1000) - 10,
      createdAt: Date.now() - 60_000,
    });

    mockConfirmPayment.mockResolvedValue({
      ok: false,
      error: {
        kind: 'Expired',
        message: 'The transaction expired before it could be processed. Please retry.',
        horizonCode: 'tx_too_late',
      },
    });

    render(
      <PaymentButton
        destination={DESTINATION}
        amount="25"
        memo="QT-EXPIRED"
        invoiceId={INVOICE_ID}
      />,
    );

    await waitFor(() => expect(mockConfirmPayment).toHaveBeenCalled());
    await waitFor(() => expect(loadPendingPayment(INVOICE_ID)).toBeNull());
    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockSendPayment).not.toHaveBeenCalled();
  });

  it('still renders and works cleanly when sessionStorage is unavailable (private mode)', async () => {
    const getItemSpy = vi
      .spyOn(Storage.prototype, 'getItem')
      .mockImplementation(() => {
        throw new Error('SecurityError: storage disabled');
      });

    render(
      <PaymentButton
        destination={DESTINATION}
        amount="25"
        memo="QT-PRIVATE"
        invoiceId={INVOICE_ID}
      />,
    );

    expect(screen.getByRole('button', { name: /pay with freighter/i })).toBeEnabled();
    expect(mockConfirmPayment).not.toHaveBeenCalled();
    getItemSpy.mockRestore();
  });
});
