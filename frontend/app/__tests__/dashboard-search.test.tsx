import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DashboardPage from '../dashboard/page';
import { invoiceApi } from '@/lib/api';
import { useWalletAddress, useWalletStatus } from '@/lib/store';
import { renderWithTestCache } from './test-query-provider';

const SELLER = 'GSELLER';
const OTHER_SELLER = 'GOTHER';

const invoices = [
  { id: 'rent', memo: 'Rent for April', sellerPublicKey: SELLER },
  { id: 'consulting', memo: 'Consulting', sellerPublicKey: SELLER },
  { id: 'foreign-rent', memo: 'Rent for May', sellerPublicKey: OTHER_SELLER },
].map((invoice) => ({ ...invoice, status: 'PENDING', amount: 1, assetCode: 'XLM' }));

vi.mock('@/lib/api', () => ({
  invoiceEventsUrl: () => null,
  sellerEventsUrl: () => null,
  invoiceApi: {
    getAll: vi.fn(),
    getStats: vi.fn(),
    getUnmatchedPayments: vi.fn().mockResolvedValue({ success: true, data: { items: [], total: 0, openCount: 0, limit: 50, offset: 0 } }),
  },
}));
vi.mock('@/lib/store', () => ({
  useWalletAddress: vi.fn(),
  useWalletStatus: vi.fn(),
  // The query cache only checks for `subscribe` on the store (#1265).
  useWalletStore: vi.fn(),
}));
// Seller pages load only with a wallet session; these tests run signed in.
vi.mock('@/lib/seller-session', () => ({
  useSellerSession: (account: string | null | undefined) => ({
    session: account ? { account, token: 'test-session', expiresAt: 4_102_444_800 } : null,
    signedIn: Boolean(account),
    signingIn: false,
    signInFailed: false,
    signIn: vi.fn(),
  }),
}));

// No delegations: the dashboard shows the signed-in seller's own invoices.
vi.mock('@/lib/seller-delegation', () => ({
  roleAllows: () => true,
  useSellerDelegation: () => ({ memberships: [], actingFor: null, role: 'owner', choose: () => undefined }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/InvoiceCard', () => ({
  default: ({ invoice }: { invoice: { id: string } }) => <div>{invoice.id}</div>,
}));
vi.mock('@/components/WalletConnect', () => ({ default: () => null }));
vi.mock('@/components/UserProfile', () => ({ default: () => null }));
vi.mock('@/components/TransactionHistory', () => ({ default: () => null }));
vi.mock('@/components/NetworkBadge', () => ({ default: () => null }));
vi.mock('@/components/InvoiceBackupExport', () => ({ default: () => null }));

afterEach(cleanup);

describe('dashboard search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useWalletAddress).mockReturnValue(SELLER);
    vi.mocked(useWalletStatus).mockReturnValue('connected');
    vi.mocked(invoiceApi.getStats).mockResolvedValue({ data: [{}] } as never);
    vi.mocked(invoiceApi.getAll).mockImplementation(
      async (params) =>
        ({
          // Include the other seller to check that the dashboard also scopes displayed rows.
          data: invoices.filter(
            (invoice) =>
              !params?.search || invoice.memo.toLowerCase().includes(params.search.toLowerCase()),
          ),
          pagination: {},
        }) as never,
    );
  });

  it('searches at two characters for the connected seller and restores the list when cleared', async () => {
    renderWithTestCache(<DashboardPage />);
    expect(await screen.findByText('rent')).toBeInTheDocument();
    expect(screen.getByText('consulting')).toBeInTheDocument();
    expect(screen.queryByText('foreign-rent')).not.toBeInTheDocument();

    const search = screen.getByRole('textbox', { name: 'Search invoices' });
    fireEvent.change(search, { target: { value: 'r' } });
    expect(screen.getByText('Type at least 2 characters to search.')).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(invoiceApi.getAll).toHaveBeenCalledTimes(1);
    expect(vi.mocked(invoiceApi.getAll).mock.lastCall?.[0]).toEqual(
      expect.objectContaining({ sellerPublicKey: SELLER, search: undefined }),
    );

    fireEvent.change(search, { target: { value: 're' } });
    await waitFor(() =>
      expect(vi.mocked(invoiceApi.getAll).mock.lastCall?.[0]).toEqual(
        expect.objectContaining({ sellerPublicKey: SELLER, search: 're' }),
      ),
    );
    await waitFor(() => expect(screen.queryByText('consulting')).not.toBeInTheDocument());
    expect(screen.getByText('rent')).toBeInTheDocument();
    expect(screen.queryByText('foreign-rent')).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: '' } });
    // Clearing returns to the previously viewed unfiltered key, which
    // renders instantly from the query cache (#1265) — no new request.
    expect(await screen.findByText('consulting')).toBeInTheDocument();
    expect(invoiceApi.getAll).toHaveBeenCalledTimes(2);
    expect(screen.getByText('rent')).toBeInTheDocument();
    expect(screen.queryByText('foreign-rent')).not.toBeInTheDocument();
  });
});
