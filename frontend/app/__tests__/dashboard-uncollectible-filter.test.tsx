import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderWithTestCache } from './test-query-provider';
import '@testing-library/jest-dom/vitest';
import DashboardPage from '../dashboard/page';
import { invoiceApi } from '@/lib/api';
import { useWalletAddress, useWalletStatus } from '@/lib/store';

const SELLER = 'GSELLERFIXTURE';

vi.mock('@/lib/api', () => ({
  invoiceEventsUrl: () => null,
  sellerEventsUrl: () => null,
  invoiceApi: {
    getAll: vi.fn(),
    getStats: vi.fn(),
  },
}));

vi.mock('@/lib/store', () => ({
  useWalletAddress: vi.fn(),
  useWalletStatus: vi.fn(),
  // The query cache registers its account-change clearer here (#1265).
  registerAccountScopedClearer: vi.fn(() => () => undefined),
}));

vi.mock('@/lib/export', () => ({
  downloadAllInvoicesCSV: vi.fn(),
  downloadPaidInvoiceCSV: vi.fn(),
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
        // The query cache passes an AbortSignal for cancellation (#1265).
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    expect(await screen.findByText('inv-uncollectible:UNCOLLECTIBLE')).toBeInTheDocument();
    expect(screen.queryByText('inv-pending:PENDING')).not.toBeInTheDocument();
  });
});
