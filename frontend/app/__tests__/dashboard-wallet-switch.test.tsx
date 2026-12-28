import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import DashboardPage from '../dashboard/page';
import { invoiceApi } from '@/lib/api';
import { useWalletAddress, useWalletStatus } from '@/lib/store';
import { renderWithTestCache } from './test-query-provider';

const FIRST_WALLET = 'GFIRSTWALLET';
const SECOND_WALLET = 'GSECONDWALLET';

vi.mock('@/lib/api', () => ({
  invoiceEventsUrl: () => null,
  sellerEventsUrl: () => null,
  invoiceApi: {
    getAll: vi.fn(),
    getStats: vi.fn(),
    importInvoiceBackup: vi.fn(),
    getUnmatchedPayments: vi.fn().mockResolvedValue({
      success: true,
      data: { items: [], total: 0, openCount: 0, limit: 50, offset: 0 },
    }),
  },
}));

vi.mock('@/lib/store', () => ({
  useWalletAddress: vi.fn(),
  useWalletStatus: vi.fn(),
  // The query cache only checks for `subscribe` on the store (#1265).
  useWalletStore: vi.fn(),
}));

// The wallet session the dashboard needs before it calls any seller route.
const sellerSession = vi.hoisted(() => ({ signedIn: true, signIn: vi.fn() }));
vi.mock('@/lib/seller-session', () => ({
  useSellerSession: (account: string | null | undefined) => {
    const signedIn = Boolean(account) && sellerSession.signedIn;
    return {
      session: signedIn ? { account, token: 'test-session', expiresAt: 4_102_444_800 } : null,
      signedIn,
      signingIn: false,
      signInFailed: false,
      signIn: sellerSession.signIn,
    };
  },
}));

vi.mock('@/lib/export', () => ({
  downloadAllInvoicesCSV: vi.fn(),
  downloadPaidInvoiceCSV: vi.fn(),
}));

// No delegations: the dashboard shows the signed-in seller's own invoices.
vi.mock('@/lib/seller-delegation', () => ({
  roleAllows: () => true,
  useSellerDelegation: () => ({ memberships: [], actingFor: null, role: 'owner', choose: () => undefined }),
}));
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/components/InvoiceCard', () => ({
  default: ({ invoice }: { invoice: { id: string } }) => (
    <div data-testid="invoice-row">{invoice.id}</div>
  ),
}));
vi.mock('@/components/WalletConnect', () => ({ default: () => null }));
vi.mock('@/components/UserProfile', () => ({ default: () => null }));
vi.mock('@/components/TransactionHistory', () => ({ default: () => null }));
vi.mock('@/components/NetworkBadge', () => ({ default: () => null }));
vi.mock('@/components/InvoiceBackupExport', () => ({ default: () => null }));

function invoice(id: string, sellerPublicKey: string) {
  return {
    id,
    status: 'PENDING',
    sellerPublicKey,
    amount: 1,
    assetCode: 'XLM',
    memo: id,
  };
}

function connectWallet(publicKey: string | null) {
  vi.mocked(useWalletAddress).mockReturnValue(publicKey);
  vi.mocked(useWalletStatus).mockReturnValue(
    publicKey !== null ? 'connected' : 'disconnected',
  );
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('dashboard wallet switching', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sellerSession.signedIn = true;
    vi.mocked(invoiceApi.getStats).mockResolvedValue({ data: [{}] } as never);
    vi.mocked(invoiceApi.getAll).mockImplementation(async (params) => {
      const seller = params?.sellerPublicKey;
      if (seller === FIRST_WALLET) {
        return { data: [invoice('first-wallet-invoice', FIRST_WALLET)], pagination: {} } as never;
      }
      if (seller === SECOND_WALLET) {
        return { data: [invoice('second-wallet-invoice', SECOND_WALLET)], pagination: {} } as never;
      }
      return { data: [], pagination: {} } as never;
    });
  });

  it('restores the selected status across reloads and ignores invalid filters for another wallet', async () => {
    connectWallet(FIRST_WALLET);
    const initial = renderWithTestCache(<DashboardPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Paid' }));
    initial.unmount();
    const view = renderWithTestCache(<DashboardPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Paid' })).toHaveAttribute('aria-pressed', 'true'));
    expect(invoiceApi.getAll).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'PAID' }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    localStorage.setItem(`quittance:dashboard:status:${SECOND_WALLET}`, 'retired');
    connectWallet(SECOND_WALLET);
    view.rerenderWithTestCache(<DashboardPage />);
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
    expect(invoiceApi.getAll).toHaveBeenLastCalledWith(expect.objectContaining({ status: undefined }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('removes the previous wallet invoice after Freighter switches accounts', async () => {
    connectWallet(FIRST_WALLET);
    const view = renderWithTestCache(<DashboardPage />);

    expect(await screen.findByText('first-wallet-invoice')).toBeInTheDocument();

    connectWallet(SECOND_WALLET);
    view.rerenderWithTestCache(<DashboardPage />);

    expect(await screen.findByText('second-wallet-invoice')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByText('first-wallet-invoice')).not.toBeInTheDocument(),
    );
  });

  it('asks a connected wallet without a session to sign in before loading invoices', async () => {
    sellerSession.signedIn = false;
    connectWallet(FIRST_WALLET);
    renderWithTestCache(<DashboardPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with wallet' }));
    expect(sellerSession.signIn).toHaveBeenCalledTimes(1);
    expect(invoiceApi.getAll).not.toHaveBeenCalled();
    expect(invoiceApi.getStats).not.toHaveBeenCalled();
  });

  it('shows a neutral checking state, not a connect prompt or invoices, while the wallet is unknown', async () => {
    vi.mocked(useWalletAddress).mockReturnValue(null);
    vi.mocked(useWalletStatus).mockReturnValue('unknown');
    renderWithTestCache(<DashboardPage />);

    expect(await screen.findByText(/checking wallet/i)).toBeInTheDocument();
    expect(screen.queryByText('Connect your wallet')).not.toBeInTheDocument();
    expect(invoiceApi.getAll).not.toHaveBeenCalled();
  });

  it('clears the list when the wallet disconnects', async () => {
    connectWallet(FIRST_WALLET);
    const view = renderWithTestCache(<DashboardPage />);

    expect(await screen.findByText('first-wallet-invoice')).toBeInTheDocument();

    connectWallet(null);
    view.rerenderWithTestCache(<DashboardPage />);

    await waitFor(() =>
      expect(screen.queryByText('first-wallet-invoice')).not.toBeInTheDocument(),
    );
  });
});
