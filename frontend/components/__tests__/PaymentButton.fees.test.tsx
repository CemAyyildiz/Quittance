import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import PaymentButton from '../PaymentButton';
import { PaymentPipelineError } from '@/lib/stellar';
import { savePendingPayment, clearPendingPayment } from '@/lib/pendingPayment';
import { resetWalletStoreForTests } from '@/lib/store';

const {
  mockSendPayment,
  mockConfirmPayment,
  mockSpeedUpPendingPayment,
  mockGetFeeStats,
  mockVerify,
  mockGetWalletNetwork,
  mockToast,
} = vi.hoisted(() => ({
  mockSendPayment: vi.fn(),
  mockConfirmPayment: vi.fn(),
  mockSpeedUpPendingPayment: vi.fn(),
  mockGetFeeStats: vi.fn(),
  mockVerify: vi.fn(),
  mockGetWalletNetwork: vi.fn(),
  mockToast: {
    error: vi.fn(),
    loading: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/lib/stellar', async () => {
  const actual = await vi.importActual<typeof import('@/lib/stellar')>('@/lib/stellar');
  return {
    ...actual,
    sendPayment: mockSendPayment,
    confirmPayment: mockConfirmPayment,
    speedUpPendingPayment: mockSpeedUpPendingPayment,
    checkAssetReadiness: vi.fn().mockResolvedValue('ok'),
    checkWalletConnection: vi.fn().mockResolvedValue(true),
    isWalletAllowed: vi.fn().mockResolvedValue(true),
    requestWalletAccess: vi.fn().mockResolvedValue(true),
    getUserPublicKey: vi.fn().mockResolvedValue('GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V'),
    getAccountBalance: vi.fn().mockResolvedValue([{ assetCode: 'XLM', balance: '10' }]),
    getPaymentPathQuotes: vi.fn().mockResolvedValue([]),
    isValidPublicKey: vi.fn().mockReturnValue(true),
    getWalletNetwork: mockGetWalletNetwork,
    getConfiguredNetwork: () => 'TESTNET',
    isTestnetNetwork: () => true,
    getNetworkMismatch: () => false,
    hasEnoughXlmForFee: () => true,
  };
});

vi.mock('@/lib/feeStats', async () => {
  const actual = await vi.importActual<typeof import('@/lib/feeStats')>('@/lib/feeStats');
  return {
    ...actual,
    getFeeStats: mockGetFeeStats,
  };
});

vi.mock('@/lib/api', () => ({
  requestTrustlineSponsorship: vi.fn(),
  confirmTrustlineSponsorship: vi.fn(),
  requestFeeSponsorship: vi.fn(),
  invoiceApi: {
    verify: mockVerify,
  },
}));

vi.mock('sonner', () => ({
  toast: mockToast,
}));

const DESTINATION = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const TX_HASH = 'd'.repeat(64);
const BUMP_HASH = 'e'.repeat(64);

describe('PaymentButton dynamic fees and recovery (#1240)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWalletStoreForTests();
    window.sessionStorage.clear();
    window.localStorage.clear();
    mockGetWalletNetwork.mockResolvedValue('TESTNET');
    mockVerify.mockResolvedValue({ data: { status: 'PAID' } });
    mockGetFeeStats.mockResolvedValue({
      bids: { low: 100, typical: 500, high: 2000 },
      isFallback: false,
      fetchedAt: Date.now(),
      maxFeeStroops: 100_000,
    });
  });

  afterEach(() => {
    cleanup();
    clearPendingPayment('inv-stuck');
  });

  it('displays the total network fee in XLM before the wallet prompt and lets the payer switch bids', async () => {
    render(<PaymentButton destination={DESTINATION} amount="10" memo="FEE-UI" />);

    await waitFor(() => {
      expect(screen.getByTestId('network-fee-xlm')).toHaveTextContent('0.00005 XLM');
    });

    const typicalRadio = screen.getByRole('radio', { name: /typical/i });
    const highRadio = screen.getByRole('radio', { name: /high/i });
    expect(typicalRadio).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(highRadio);
    expect(highRadio).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('network-fee-xlm')).toHaveTextContent('0.0002 XLM');
  });

  it('informs the payer when fallback fee estimates are used', async () => {
    mockGetFeeStats.mockResolvedValue({
      bids: { low: 100, typical: 500, high: 2000 },
      isFallback: true,
      fetchedAt: Date.now(),
      maxFeeStroops: 100_000,
    });

    render(<PaymentButton destination={DESTINATION} amount="10" memo="FEE-FALLBACK" />);

    expect(await screen.findByTestId('fee-fallback-notice')).toHaveTextContent(/fallback fee/i);
  });

  it('maps tx_insufficient_fee to a clear message with an action that rebuilds at the next bid', async () => {
    mockSendPayment
      .mockRejectedValueOnce(
        new PaymentPipelineError({
          kind: 'InsufficientFee',
          horizonCode: 'tx_insufficient_fee',
          message: 'The offered fee was too low. Please retry with a higher fee.',
        }),
      )
      .mockResolvedValueOnce(TX_HASH);

    const onSuccess = vi.fn();
    render(
      <PaymentButton
        destination={DESTINATION}
        amount="10"
        memo="FEE-LOW"
        invoiceId="inv-fee-retry"
        onSuccess={onSuccess}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('network-fee-xlm')).toHaveTextContent('0.00005 XLM');
    });

    fireEvent.click(screen.getByRole('button', { name: /pay with freighter/i }));

    const alert = await screen.findByTestId('insufficient-fee-alert');
    expect(alert).toHaveTextContent(/fee was too low/i);

    const retryBtn = screen.getByRole('button', { name: /retry with high fee/i });
    fireEvent.click(retryBtn);

    await waitFor(() => expect(mockSendPayment).toHaveBeenCalledTimes(2));
    expect(mockSendPayment.mock.calls[1][5]).toEqual({
      feeTier: 'high',
      feePerOpStroops: 2000,
    });
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(TX_HASH));
  });

  it('offers to speed up a stuck pending payment whose bid is below the current typical bid', async () => {
    savePendingPayment({
      invoiceId: 'inv-stuck',
      txHash: TX_HASH,
      signedXdr: 'AAAA_STUCK_XDR',
      innerSignedXdr: 'AAAA_STUCK_XDR',
      maxTime: Math.floor(Date.now() / 1000) + 600,
      feePerOpStroops: 100, // below current typical (500)
      operationCount: 1,
      isFeeBump: false,
      createdAt: Date.now() - 30_000,
    });

    mockConfirmPayment.mockImplementation(async (_pending, options) => {
      options?.onStillPending?.(20_000);
      return new Promise(() => {}); // remains pending until user speeds it up
    });
    mockSpeedUpPendingPayment.mockResolvedValue({
      ok: true,
      value: { txHash: BUMP_HASH, updatedRecord: {} },
    });

    const onSuccess = vi.fn();
    render(
      <PaymentButton
        destination={DESTINATION}
        amount="10"
        memo="FEE-STUCK"
        invoiceId="inv-stuck"
        stuckPendingThresholdMs={10_000}
        onSuccess={onSuccess}
      />,
    );

    const banner = await screen.findByTestId('speed-up-payment-banner');
    expect(banner).toHaveTextContent(/below the current typical bid/i);

    fireEvent.click(screen.getByRole('button', { name: /speed up with fee bump/i }));

    await waitFor(() =>
      expect(mockSpeedUpPendingPayment).toHaveBeenCalledWith(
        expect.objectContaining({ txHash: TX_HASH, innerSignedXdr: 'AAAA_STUCK_XDR' }),
        expect.objectContaining({ targetFeePerOpStroops: 2000 }),
      ),
    );
    await waitFor(() => expect(mockVerify).toHaveBeenCalledWith('inv-stuck', BUMP_HASH, expect.anything()));
    expect(onSuccess).toHaveBeenCalledWith(BUMP_HASH);
  });
});
