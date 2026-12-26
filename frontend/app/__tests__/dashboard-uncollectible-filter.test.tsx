import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import DashboardPage from '../dashboard/page';
import { invoiceApi } from '@/lib/api';
import { useWalletAddress, useWalletStatus } from '@/lib/store';
import { renderWithTestCache } from './test-query-provider';

const SELLER = 'GSELLERFIXTURE';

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

vi.mock('@/lib/export', () => ({
  downloadAllInvoicesCSV: vi.fn(),
  downloadPaidInvoiceCSV: vi.fn(),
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
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/components/InvoiceCard', () => ({
  default: ({ invoice }: { invoice: { id: string; status: string } }) => (
    <div data-testid="invoice-row">
      {invoice.id}:{invoice.status}
    </div>
  ),
}));
vi.mock('@/components/WalletConnect', () => ({ default: () => null }));
vi.mock('@/components/UserProfile', () => ({ default: () => null }));
vi.mock('@/components/TransactionHistory', () => ({ default: () => null }));
vi.mock('@/components/NetworkBadge', () => ({ default: () => null }));
vi.mock('@/components/InvoiceBackupExport', () => ({ default: () => null }));

function invoice(id: string, status: string) {
  return {
    id,
    status,
    sellerPublicKey: SELLER,
    amount: 1,
    assetCode: 'XLM',
    memo: id,
  };
}

describe('dashboard uncollectible filter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useWalletAddress).mockReturnValue(SELLER);
    vi.mocked(useWalletStatus).mockReturnValue('connected');
    vi.mocked(invoiceApi.getStats).mockResolvedValue({ data: [{}] } as never);
    vi.mocked(invoiceApi.getAll).mockImplementation(async (params) => {
      if (params?.status === 'UNCOLLECTIBLE') {
        return {
          data: [invoice('inv-uncollectible', 'UNCOLLECTIBLE')],
          pagination: {},
        } as never;
      }
      return {
        data: [invoice('inv-pending', 'PENDING')],
        pagination: {},
      } as never;
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('still shows an uncollectible invoice after the dashboard filter is selected', async () => {
    renderWithTestCache(<DashboardPage />);

    expect(await screen.findByText('inv-pending:PENDING')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Uncollectible' }));

    await waitFor(() => {
      expect(invoiceApi.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'UNCOLLECTIBLE', sellerPublicKey: SELLER }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    expect(await screen.findByText('inv-uncollectible:UNCOLLECTIBLE')).toBeInTheDocument();
    expect(screen.queryByText('inv-pending:PENDING')).not.toBeInTheDocument();
  });
});
