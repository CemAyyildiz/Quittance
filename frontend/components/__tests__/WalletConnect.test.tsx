// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { useState } from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const registryMocks = vi.hoisted(() => ({
  getActiveWalletAdapter: vi.fn().mockResolvedValue({ id: 'freighter' }),
  getAvailableWalletAdapters: vi.fn().mockResolvedValue([]),
  selectWalletAdapter: vi.fn().mockResolvedValue(undefined),
}));

const FREIGHTER_INSTALL_URL = 'https://www.freighter.app/';

vi.mock('@/lib/stellar', () => ({
  checkWalletConnection: vi.fn().mockResolvedValue(false),
  requestWalletAccess: vi.fn().mockRejectedValue(new Error('Freighter not available')),
  getUserPublicKey: vi.fn().mockResolvedValue(null),
  getAccountBalance: vi.fn().mockResolvedValue([]),
  getWalletNetwork: vi.fn().mockResolvedValue('TESTNET'),
  getConfiguredNetwork: () => 'TESTNET',
  getNetworkMismatch: (wallet: string, configured: string) =>
    wallet !== 'UNKNOWN' && wallet !== configured,
}));
vi.mock('@/lib/wallet/registry', () => registryMocks);

vi.mock('@/lib/store', () => ({
  useWalletStore: vi.fn(() => ({
    publicKey: null,
    balance: '0',
    connected: false,
    setWallet: vi.fn(),
    updateBalance: vi.fn(),
    disconnect: vi.fn(),
  })),
}));

vi.mock('@/lib/payment-monitor', () => ({
  paymentMonitor: {
    isMonitoring: vi.fn().mockReturnValue(false),
    startMonitoring: vi.fn(),
    stopMonitoring: vi.fn(),
    getState: vi.fn().mockReturnValue('idle'),
    onStateChange: vi.fn(() => () => undefined),
  },
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('lucide-react', () => ({
  Wallet: (props: any) => <svg data-testid="icon-wallet" {...props} />,
  LogOut: (props: any) => <svg data-testid="icon-logout" {...props} />,
  Loader2: (props: any) => <svg data-testid="icon-loader" {...props} />,
  ExternalLink: (props: any) => <svg data-testid="icon-external" {...props} />,
  Bell: (props: any) => <svg data-testid="icon-bell" {...props} />,
  BellOff: (props: any) => <svg data-testid="icon-bell-off" {...props} />,
}));

vi.mock('@/lib/utils', () => ({
  formatAddress: (addr: string, chars: number = 4) =>
    `${addr.slice(0, chars)}...${addr.slice(-chars)}`,
}));

vi.mock('@/lib/explorerUrl', () => ({
  explorerAccountUrl: (key: string) => `https://stellar.expert/testnet/account/${key}`,
}));

import WalletConnect from '../WalletConnect';
import { requestWalletAccess } from '@/lib/stellar';
import { useWalletStore } from '@/lib/store';
import { paymentMonitor } from '@/lib/payment-monitor';
import { toast } from 'sonner';

function FreighterGuard() {
  const [freighterUnavailable, setFreighterUnavailable] = useState(false);
  return (
    <>
      <WalletConnect onConnectionFailure={() => setFreighterUnavailable(true)} />
      {freighterUnavailable && (
        <a
          href={FREIGHTER_INSTALL_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          Install Freighter
        </a>
      )}
    </>
  );
}

describe('WalletConnect', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registryMocks.getAvailableWalletAdapters.mockResolvedValue([]);
    registryMocks.getActiveWalletAdapter.mockResolvedValue({ id: 'freighter' });
    registryMocks.selectWalletAdapter.mockResolvedValue(undefined);
  });

  it('renders Connect Wallet button when not connected', () => {
    render(<WalletConnect />);
    expect(screen.getByRole('button', { name: /connect wallet/i })).toBeInTheDocument();
  });

  it('calls onConnectionFailure when Freighter is unavailable', async () => {
    const onConnectionFailure = vi.fn();
    render(<WalletConnect onConnectionFailure={onConnectionFailure} />);

    screen.getByRole('button', { name: /connect wallet/i }).click();

    await waitFor(() => {
      expect(requestWalletAccess).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(onConnectionFailure).toHaveBeenCalled();
    });
  });

  it('renders install link with FREIGHTER_INSTALL_URL when Freighter is unavailable', async () => {
    render(<FreighterGuard />);

    screen.getByRole('button', { name: /connect wallet/i }).click();

    await waitFor(() => {
      const link = screen.getByRole('link', { name: /install freighter/i });
      expect(link).toBeInTheDocument();
      expect(link).toHaveAttribute('href', FREIGHTER_INSTALL_URL);
    });
  });

  it('shows toast error when Freighter is unavailable', async () => {
    render(<WalletConnect />);

    screen.getByRole('button', { name: /connect wallet/i }).click();

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringContaining('Freighter')
      );
    });
  });

  it('lets the user choose and remember an available wallet adapter', async () => {
    registryMocks.getAvailableWalletAdapters.mockResolvedValue([
      { id: 'freighter', name: 'Freighter' },
      { id: 'walletconnect', name: 'WalletConnect' },
    ]);
    registryMocks.getActiveWalletAdapter.mockResolvedValue({ id: 'freighter' });
    render(<WalletConnect />);

    const chooser = await screen.findByRole('combobox', { name: 'Choose wallet' });
    expect(chooser).toHaveValue('freighter');
    expect(screen.getByRole('option', { name: 'WalletConnect' })).toBeInTheDocument();

    fireEvent.change(chooser, { target: { value: 'walletconnect' } });
    await waitFor(() => {
      expect(registryMocks.selectWalletAdapter).toHaveBeenCalledWith('walletconnect');
      expect(chooser).toHaveValue('walletconnect');
    });
  });
});

describe('WalletConnect connected-state button names', () => {
  const PUBLIC_KEY = 'GCONNECTED7W2N7W2N7W2N7W2N7W2N7W2N7W2N7W2N7W2N7';

  // The disconnect button has no visible text, so its accessible name can only
  // come from aria-label. Same for the monitoring toggle and the mobile
  // explorer button, which is icon-only.
  const EXPLORER_NAME = 'View wallet on Stellar Explorer';
  const DISCONNECT_NAME = 'Disconnect wallet';
  const MONITORING_ON = 'Monitoring active';
  const MONITORING_OFF = 'Start monitoring';

  const connectedStore = () => ({
    publicKey: PUBLIC_KEY,
    balance: '100.00',
    connected: true,
    setWallet: vi.fn(),
    updateBalance: vi.fn(),
    disconnect: vi.fn(),
  });

  const disconnectedStore = () => ({
    publicKey: null,
    balance: '0',
    connected: false,
    setWallet: vi.fn(),
    updateBalance: vi.fn(),
    disconnect: vi.fn(),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useWalletStore).mockImplementation(connectedStore);
    vi.mocked(paymentMonitor.isMonitoring).mockImplementation(() => false);
  });

  afterEach(() => {
    // Restore the module-level defaults so the disconnected suite above and any
    // later file importing these mocks see the original behaviour.
    vi.mocked(useWalletStore).mockImplementation(disconnectedStore);
    vi.mocked(paymentMonitor.isMonitoring).mockImplementation(() => false);
  });

  it('names the explorer, disconnect, and monitoring buttons when connected', () => {
    render(<WalletConnect />);

    // The explorer button is rendered twice (desktop and small-screen) and both
    // currently share one aria-label. Query every match and require only that at
    // least one carries the name, so this deliberately does NOT pin the desktop
    // button to any particular label.
    const explorerButtons = screen.getAllByRole('button', { name: EXPLORER_NAME });
    expect(explorerButtons.length).toBeGreaterThan(0);
    expect(
      explorerButtons.some((button) => button.getAttribute('aria-label') === EXPLORER_NAME)
    ).toBe(true);

    // These two have no text content at all, so the accessible name can only come
    // from aria-label. Assert the attribute too, because `title` mirrors the same
    // strings and would otherwise mask a dropped aria-label.
    const disconnect = screen.getByRole('button', { name: DISCONNECT_NAME });
    expect(disconnect).toBeInTheDocument();
    expect(disconnect).toHaveAttribute('aria-label', DISCONNECT_NAME);

    // Monitoring auto-starts on mount, so the toggle reports the active name.
    const monitoring = screen.getByRole('button', { name: MONITORING_ON });
    expect(monitoring).toBeInTheDocument();
    expect(monitoring).toHaveAttribute('aria-label', MONITORING_ON);
  });

  it('reports an already-connected wallet to its caller', async () => {
    const onConnect = vi.fn();
    render(<WalletConnect onConnect={onConnect} />);

    await waitFor(() => {
      expect(onConnect).toHaveBeenCalledWith(PUBLIC_KEY);
    });
  });

  it('renames the monitoring button to Start monitoring once monitoring is paused', async () => {
    render(<WalletConnect />);

    // Active on mount, because the effect starts monitoring for the connected key.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: MONITORING_ON })).toBeInTheDocument();
    });
    expect(paymentMonitor.startMonitoring).toHaveBeenCalledWith(
      PUBLIC_KEY,
      expect.any(Function)
    );

    fireEvent.click(screen.getByRole('button', { name: MONITORING_ON }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: MONITORING_OFF })).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: MONITORING_OFF })).toHaveAttribute(
      'aria-label',
      MONITORING_OFF
    );
    expect(screen.queryByRole('button', { name: MONITORING_ON })).not.toBeInTheDocument();
    expect(paymentMonitor.stopMonitoring).toHaveBeenCalledWith(PUBLIC_KEY);
  });
});
