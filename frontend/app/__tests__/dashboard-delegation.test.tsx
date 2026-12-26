import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import DashboardPage from '../dashboard/page';
import { getSellerMemberships, invoiceApi } from '@/lib/api';
import { renderWithTestCache } from './test-query-provider';
import { useWalletAddress, useWalletStatus } from '@/lib/store';

const DELEGATE = 'GDELEGATEWALLETACCOUNT0000000000000000000000000000000001';
const SELLER = 'GSELLERACCOUNTFORDELEGATION00000000000000000000000000002';

vi.mock('@/lib/api', () => ({
  invoiceEventsUrl: () => null,
  sellerEventsUrl: () => null,
  getSellerMemberships: vi.fn(),
  importInvoiceBackup: vi.fn(),
  invoiceApi: {
    getAll: vi.fn(),
    getStats: vi.fn(),
    getUnmatchedPayments: vi.fn().mockResolvedValue({ success: true, data: { items: [], total: 0, openCount: 0, limit: 50, offset: 0 } }),
  },
}));

vi.mock('@/lib/store', () => ({ useWalletAddress: vi.fn(), useWalletStatus: vi.fn(), useWalletStore: vi.fn() }));

// The acting-for choice lives with the session; a small store stands in for it.
const acting = vi.hoisted(() => {
  let value: string | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next: string | null) => {
      value = next;
      listeners.forEach((listener) => listener());
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset: () => {
      value = null;
    },
  };
});

vi.mock('@/lib/seller-session', () => ({
  useSellerSession: (account: string | null | undefined) => ({
    session: account ? { account, token: 'test-session', expiresAt: 4_102_444_800 } : null,
    signedIn: Boolean(account),
    signingIn: false,
    signInFailed: false,
    signIn: vi.fn(),
  }),
  getActingFor: () => acting.get(),
  setActingFor: (account: string | null) => acting.set(account),
  subscribeSellerSession: (listener: () => void) => acting.subscribe(listener),
}));

vi.mock('@/lib/export', () => ({ downloadAllInvoicesCSV: vi.fn(), downloadPaidInvoiceCSV: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/InvoiceCard', () => ({
  default: ({ invoice }: { invoice: { id: string } }) => <div data-testid="invoice-row">{invoice.id}</div>,
}));
vi.mock('@/components/WalletConnect', () => ({ default: () => null }));
vi.mock('@/components/UserProfile', () => ({ default: () => null }));
vi.mock('@/components/TransactionHistory', () => ({ default: () => null }));
vi.mock('@/components/NetworkBadge', () => ({ default: () => null }));
vi.mock('@/components/InvoiceBackupExport', () => ({ default: () => null }));

afterEach(() => {
  cleanup();
  acting.reset();
  localStorage.clear();
});

describe('dashboard acting for a seller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useWalletAddress).mockReturnValue(DELEGATE);
    vi.mocked(useWalletStatus).mockReturnValue('connected');
    vi.mocked(getSellerMemberships).mockResolvedValue([
      { sellerAccount: DELEGATE, role: 'owner' },
      { sellerAccount: SELLER, role: 'viewer' },
    ]);
    vi.mocked(invoiceApi.getAll).mockImplementation(async (params: any) => ({
      success: true,
      data: [{ id: `inv-${params.sellerPublicKey}`, status: 'PENDING', sellerPublicKey: params.sellerPublicKey, amount: 1, assetCode: 'XLM', memo: 'x' }],
      pagination: {},
    }) as never);
    vi.mocked(invoiceApi.getStats).mockResolvedValue({ success: true, data: [{}] } as never);
  });

  it('switches to the delegating seller and hides actions the role does not allow', async () => {
    renderWithTestCache(<DashboardPage />);
    expect(await screen.findByText(`inv-${DELEGATE}`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import JSON' })).toBeInTheDocument();

    const switcher = await screen.findByLabelText('Acting for');
    fireEvent.change(switcher, { target: { value: SELLER } });

    expect(await screen.findByText(`inv-${SELLER}`)).toBeInTheDocument();
    expect(vi.mocked(invoiceApi.getAll)).toHaveBeenLastCalledWith(expect.objectContaining({ sellerPublicKey: SELLER }), expect.anything());
    expect(screen.queryByRole('button', { name: 'Import JSON' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'New Invoice' })).not.toBeInTheDocument();

    fireEvent.change(switcher, { target: { value: '' } });
    await waitFor(() => expect(screen.getByText(`inv-${DELEGATE}`)).toBeInTheDocument());
  });

  it('shows no switcher without delegations', async () => {
    vi.mocked(getSellerMemberships).mockResolvedValue([{ sellerAccount: DELEGATE, role: 'owner' }]);
    renderWithTestCache(<DashboardPage />);
    expect(await screen.findByText(`inv-${DELEGATE}`)).toBeInTheDocument();
    expect(screen.queryByLabelText('Acting for')).not.toBeInTheDocument();
  });
});
