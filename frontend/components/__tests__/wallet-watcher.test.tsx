import { StrictMode } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

/**
 * #1264: WalletConnect, PaymentButton and InvoiceForm used to each poll
 * the wallet network every 500 ms. Mounted together they must now share
 * the single wallet watcher: one watcher, one network query per tick —
 * also under React strict mode's double effects.
 */

const wallet = vi.hoisted(() => ({
  address: 'GPAYERWALLETADDRESS',
  network: 'TESTNET' as 'TESTNET' | 'PUBLIC',
}));

vi.mock('@/lib/stellar', () => ({
  checkWalletConnection: vi.fn(async () => true),
  isWalletAllowed: vi.fn(async () => true),
  requestWalletAccess: vi.fn(async () => true),
  getUserPublicKey: vi.fn(async () => wallet.address),
  getWalletNetwork: vi.fn(async () => wallet.network),
  getConfiguredNetwork: () => 'TESTNET',
  getNetworkMismatch: (network: string, configured: string) =>
    network !== 'UNKNOWN' && network !== configured,
  getAccountBalance: vi.fn(async () => [
    { assetCode: 'XLM', balance: '10.0000000' },
  ]),
  checkAssetReadiness: vi.fn(async () => 'ok'),
  getTrustlineReserveRisk: vi.fn(async () => 'self-funded'),
  openSponsoredTrustline: vi.fn(),
  sendPayment: vi.fn(),
  getPaymentPathQuotes: vi.fn(async () => []),
  requestFriendbotFunding: vi.fn(),
  isTestnetNetwork: () => true,
  isValidPublicKey: () => true,
  hasEnoughXlmForFee: () => true,
}));

vi.mock('@/lib/api', () => ({
  invoiceApi: { create: vi.fn(), verify: vi.fn() },
  requestFeeSponsorship: vi.fn(),
  requestTrustlineSponsorship: vi.fn(),
  confirmTrustlineSponsorship: vi.fn(),
}));

vi.mock('@/lib/payment-monitor', () => ({
  paymentMonitor: {
    isMonitoring: vi.fn(() => false),
    startMonitoring: vi.fn(),
    stopMonitoring: vi.fn(),
    getState: vi.fn(() => 'idle'),
    onStateChange: vi.fn(() => () => undefined),
  },
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    loading: vi.fn(),
  },
}));

import WalletConnect from '../WalletConnect';
import PaymentButton from '../PaymentButton';
import InvoiceForm from '../InvoiceForm';
import { getWalletNetwork } from '@/lib/stellar';
import {
  WALLET_WATCH_INTERVAL_MS,
  getActiveWalletWatcherCount,
  resetWalletStoreForTests,
  useWalletStore,
} from '@/lib/store';

function mountAll() {
  return render(
    <StrictMode>
      <WalletConnect />
      <PaymentButton
        destination="GDESTINATIONWALLETADDRESS"
        amount="10"
        memo="INV-1"
      />
      <InvoiceForm />
    </StrictMode>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  resetWalletStoreForTests();
  wallet.network = 'TESTNET';
  // Returning user: intent persisted, account re-read by the watcher.
  useWalletStore.setState({ intentToStayConnected: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetWalletStoreForTests();
  window.localStorage.clear();
});

describe('single wallet watcher across components', () => {
  it('mounting WalletConnect + PaymentButton + InvoiceForm starts one watcher with one network query per tick', async () => {
    vi.useFakeTimers();
    mountAll();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getActiveWalletWatcherCount()).toBe(1);
    expect(useWalletStore.getState().status).toBe('connected');
    expect(useWalletStore.getState().address).toBe(wallet.address);

    vi.mocked(getWalletNetwork).mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WALLET_WATCH_INTERVAL_MS);
    });
    expect(getWalletNetwork).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(WALLET_WATCH_INTERVAL_MS);
    });
    expect(getWalletNetwork).toHaveBeenCalledTimes(2);
    expect(getActiveWalletWatcherCount()).toBe(1);
  });

  it('stops the watcher when the last wallet component unmounts', async () => {
    vi.useFakeTimers();
    const view = mountAll();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getActiveWalletWatcherCount()).toBe(1);

    view.unmount();
    expect(getActiveWalletWatcherCount()).toBe(0);

    vi.mocked(getWalletNetwork).mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WALLET_WATCH_INTERVAL_MS * 3);
    });
    expect(getWalletNetwork).not.toHaveBeenCalled();
  });

  it('shows the network mismatch from the shared store in every component', async () => {
    wallet.network = 'PUBLIC';
    mountAll();

    // WalletConnect, PaymentButton and InvoiceForm each surface it, all
    // from the one store snapshot.
    const alerts = await screen.findAllByRole('alert');
    const mismatchAlerts = alerts.filter((alert) =>
      alert.textContent?.includes('Network mismatch'),
    );
    expect(mismatchAlerts.length).toBe(3);
    expect(useWalletStore.getState().networkMismatch).toBe(true);
  });
});
