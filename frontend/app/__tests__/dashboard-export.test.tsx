import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import DashboardPage from '../dashboard/page';
import { invoiceApi } from '@/lib/api';
import { useWalletAddress, useWalletStatus } from '@/lib/store';
import { downloadAllInvoicesCSV, downloadPaidInvoiceCSV } from '@/lib/export';
import { renderWithTestCache } from './test-query-provider';

const SELLER = 'GSELLER';

vi.mock('@/lib/api', () => ({
  invoiceEventsUrl: () => null,
  sellerEventsUrl: () => null,
  invoiceApi: {
    getAll: vi.fn(),
    getStats: vi.fn(),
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

// No delegations: the dashboard shows the signed-in seller's own invoices.
vi.mock('@/lib/seller-delegation', () => ({
  roleAllows: () => true,
  useSellerDelegation: () => ({ memberships: [], actingFor: null, role: 'owner', choose: () => undefined }),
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

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/components/InvoiceCard', () => ({ default: () => null }));
vi.mock('@/components/WalletConnect', () => ({ default: () => null }));
vi.mock('@/components/UserProfile', () => ({ default: () => null }));
vi.mock('@/components/TransactionHistory', () => ({ default: () => null }));
vi.mock('@/components/NetworkBadge', () => ({ default: () => null }));

function invoice(id: string, status: string, sellerPublicKey = SELLER) {
  return {
    id,
    status,
    sellerPublicKey,
    amount: 1,
    assetCode: 'XLM',
    memo: id,
  };
}

describe('Dashboard CSV exports', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useWalletAddress).mockReturnValue(SELLER);
    vi.mocked(useWalletStatus).mockReturnValue('connected');
    vi.mocked(invoiceApi.getStats).mockResolvedValue({ data: [{}] } as never);
  });

  it('exports all paid pages while excluding invoices for another seller', async () => {
    const paidFirstPage = invoice('paid-1', 'PAID');
    const foreignInvoice = invoice('foreign', 'PAID', 'GOTHER');
    const paidSecondPage = invoice('paid-2', 'PAID');

    vi.mocked(invoiceApi.getAll).mockImplementation(async (params) => {
      if (params?.status !== 'PAID') {
        return { data: [], pagination: {} } as never;
      }
      if (!params.cursor) {
        return {
          data: [paidFirstPage, foreignInvoice],
          pagination: { nextCursor: 'paid-page-2' },
        } as never;
      }
      return { data: [paidSecondPage], pagination: {} } as never;
    });

    renderWithTestCache(<DashboardPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Export paid CSV' }));

    await waitFor(() => {
      expect(downloadPaidInvoiceCSV).toHaveBeenCalledWith(
        [paidFirstPage, paidSecondPage],
        { sellerPublicKey: SELLER, includeCustomerEmail: false },
      );
    });
  });

  it('exports all statuses across pages regardless of the visible status filter', async () => {
    const pending = invoice('pending-1', 'PENDING');
    const paid = invoice('paid-1', 'PAID');
    const allStatusPages = vi.fn(async (params) => {
      if (params?.status === 'PAID') {
        return { data: [paid], pagination: {} } as never;
      }
      if (!params?.cursor) {
        return { data: [pending], pagination: { nextCursor: 'all-page-2' } } as never;
      }
      return { data: [paid], pagination: {} } as never;
    });
    vi.mocked(invoiceApi.getAll).mockImplementation(allStatusPages);

    renderWithTestCache(<DashboardPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Paid' }));
    await waitFor(() => {
      expect(allStatusPages).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'PAID' }),
        // The query cache passes an AbortSignal for cancellation (#1265).
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'Export all CSV' }));
    await waitFor(() => {
      expect(downloadAllInvoicesCSV).toHaveBeenCalledWith([pending, paid], {
        sellerPublicKey: SELLER,
        includeCustomerEmail: false,
      });
    });
  });

  it('includes customer emails only for the opted-in download', async () => {
    const paid = {
      ...invoice('paid-1', 'PAID'),
      customerEmail: 'client@example.com',
    };
    vi.mocked(invoiceApi.getAll).mockImplementation(async (params) => {
      if (params?.status === 'PAID') {
        return { data: [paid], pagination: {} } as never;
      }
      return { data: [paid], pagination: {} } as never;
    });

    renderWithTestCache(<DashboardPage />);
    const optIn = await screen.findByRole('checkbox', {
      name: 'Include customer emails in this CSV',
    });
    expect(optIn).not.toBeChecked();

    fireEvent.click(optIn);
    fireEvent.click(screen.getByRole('button', { name: 'Export paid CSV' }));

    await waitFor(() => {
      expect(downloadPaidInvoiceCSV).toHaveBeenCalledWith([paid], {
        sellerPublicKey: SELLER,
        includeCustomerEmail: true,
      });
    });
    await waitFor(() => {
      expect(optIn).not.toBeChecked();
    });
    expect(paid.customerEmail).toBe('client@example.com');

    fireEvent.click(screen.getByRole('button', { name: 'Export paid CSV' }));
    await waitFor(() => {
      expect(downloadPaidInvoiceCSV).toHaveBeenLastCalledWith([paid], {
        sellerPublicKey: SELLER,
        includeCustomerEmail: false,
      });
    });
  });
});
