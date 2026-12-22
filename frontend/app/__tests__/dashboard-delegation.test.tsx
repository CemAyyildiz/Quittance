import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import DashboardPage from '../dashboard/page';
import { invoiceApi, sellerApi } from '@/lib/api';
import { useWalletStore } from '@/lib/store';

const DELEGATE = 'GDELEGATEWALLET';
const SELLER = 'GSELLERACCOUNT';

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return {
    ...actual,
    invoiceApi: {
      getAll: vi.fn(),
      getStats: vi.fn(),
    },
    sellerApi: {
      getMemberships: vi.fn(),
    },
    setActingForAccount: vi.fn(),
  };
});

vi.mock('@/lib/seller-session', () => ({
  signInSeller: vi.fn().mockResolvedValue('session-token'),
}));

vi.mock('@/lib/store', () => ({
  useWalletStore: vi.fn(),
}));

vi.mock('@/lib/export', () => ({
  downloadAllInvoicesCSV: vi.fn(),
  downloadPaidInvoiceCSV: vi.fn(),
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

afterEach(() => {
  cleanup();
});

describe('dashboard account switcher and viewer role', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useWalletStore).mockReturnValue({
      connected: true,
      publicKey: DELEGATE,
    } as never);
    vi.mocked(invoiceApi.getStats).mockResolvedValue({ data: [{}] } as never);
    vi.mocked(invoiceApi.getAll).mockImplementation(async (params) => {
      const seller = params?.sellerPublicKey;
      if (seller === SELLER) {
        return {
          data: [{ id: 'seller-invoice', status: 'PENDING', sellerPublicKey: SELLER, amount: 1, assetCode: 'XLM', memo: 'S' }],
          pagination: {},
        } as never;
      }
      return { data: [], pagination: {} } as never;
    });
    vi.mocked(sellerApi.getMemberships).mockResolvedValue({
      success: true,
      data: [
        { sellerAccount: DELEGATE, role: 'owner' },
        { sellerAccount: SELLER, role: 'viewer' },
      ],
    } as never);
  });

  it('shows the account switcher when the session has memberships', async () => {
    render(<DashboardPage />);
    expect(await screen.findByLabelText('Account switcher')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /viewer/i })).toBeInTheDocument();
  });

  it('hides write actions under the viewer role after switching accounts', async () => {
    render(<DashboardPage />);
    const switcher = await screen.findByLabelText('Account switcher');
    fireEvent.change(switcher, { target: { value: SELLER } });

    expect(await screen.findByText('seller-invoice')).toBeInTheDocument();
    expect(screen.queryByLabelText('New Invoice')).not.toBeInTheDocument();
    expect(screen.queryByText('Import JSON')).not.toBeInTheDocument();
    expect(screen.queryByText('Create invoice')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(invoiceApi.getAll).toHaveBeenCalledWith(expect.objectContaining({ sellerPublicKey: SELLER })),
    );
  });
});
