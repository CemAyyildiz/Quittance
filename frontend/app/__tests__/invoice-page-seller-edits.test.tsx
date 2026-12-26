import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import InvoiceDetailPage from '../invoice/[id]/page';
import { invoiceApi } from '@/lib/api';
import { resetWalletStoreForTests } from '@/lib/store';
import { renderWithTestCache } from './test-query-provider';

const SELLER = 'GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V';
const OTHER = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKL';

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'inv_1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

// The wallet store watcher probes through these helpers (#1264); the
// stand-in WalletConnect below drives the hoisted address.
const wallet = vi.hoisted(() => ({ address: null as string | null }));
vi.mock('@/lib/stellar', () => ({
  checkWalletConnection: vi.fn().mockResolvedValue(true),
  isWalletAllowed: vi.fn().mockResolvedValue(true),
  getUserPublicKey: vi.fn(async () => wallet.address),
  getWalletNetwork: vi.fn().mockResolvedValue('TESTNET'),
  getConfiguredNetwork: () => 'TESTNET',
  getNetworkMismatch: (network: string, configured: string) =>
    network !== 'UNKNOWN' && network !== configured,
  getAccountBalance: vi
    .fn()
    .mockResolvedValue([{ assetCode: 'XLM', balance: '10.0000000' }]),
  requestWalletAccess: vi.fn().mockResolvedValue(true),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn() },
}));

vi.mock('@/lib/api', () => ({
  invoiceEventsUrl: () => null,
  sellerEventsUrl: () => null,
  invoiceApi: {
    getById: vi.fn(),
    getPaymentInfo: vi.fn(),
    cancel: vi.fn(),
    markUncollectible: vi.fn(),
    updateDescription: vi.fn(),
    getUnmatchedPayments: vi.fn().mockResolvedValue({ success: true, data: { items: [], total: 0, openCount: 0, limit: 50, offset: 0 } }),
  },
}));

// The connected wallet counts as signed in (the session flow has its own tests).
vi.mock('@/lib/seller-session', () => ({
  // The wallet store clears/reads the session on account change (#1264).
  clearSellerSession: vi.fn(),
  readSellerSession: () => null,
  useSellerSession: (account: string | null | undefined) => ({
    session: account ? { account, token: 'test-token', expiresAt: 0 } : null,
    signedIn: Boolean(account),
    signingIn: false,
    signInFailed: false,
    signIn: vi.fn(),
  }),
}));

vi.mock('@/lib/export', () => ({
  openInvoicePDF: vi.fn(),
  createPayerProofLink: vi.fn(),
  proofDownloadErrorMessage: () => '',
}));
vi.mock('@/lib/anchor', () => ({ submitAnchorTransaction: vi.fn() }));
vi.mock('@/components/SellerSignIn', () => ({ default: () => null }));
// WalletConnect adopts the wallet into the single wallet store; the page
// reads the address from there (#1264), so the stand-in does the same.
vi.mock('@/components/WalletConnect', async () => {
  const { useWalletStore } = await import('@/lib/store');
  const connect = (address: string) => {
    wallet.address = address;
    useWalletStore.setState({
      status: 'connected',
      address,
      publicKey: address,
      connected: true,
      intentToStayConnected: true,
    });
  };
  return {
    default: () => (
      <div>
        <button
          type="button"
          onClick={() => connect('GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V')}
        >
          connect-seller
        </button>
        <button
          type="button"
          onClick={() => connect('GABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKL')}
        >
          connect-other
        </button>
      </div>
    ),
  };
});
vi.mock('@/components/UserProfile', async () => {
  const { useWalletStore } = await import('@/lib/store');
  return {
    default: () => (
      <button
        type="button"
        onClick={() => {
          wallet.address = null;
          useWalletStore.getState().disconnect();
        }}
      >
        disconnect
      </button>
    ),
  };
});
vi.mock('@/components/PaymentReceipt', () => ({ default: () => null }));
vi.mock('@/components/PaymentQrCodes', () => ({ default: () => null }));
vi.mock('@/components/PaymentStatus', () => ({ default: () => null }));
vi.mock('@/components/StatusHistory', () => ({ default: () => null }));

const pendingInvoice = {
  id: 'inv_1',
  sellerPublicKey: SELLER,
  amount: 12.5,
  assetCode: 'XLM',
  memo: 'INV-1',
  description: 'Website redesign',
  status: 'PENDING',
  paymentTxHash: null,
  createdAt: '2024-06-15T12:34:56.000Z',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
};

beforeEach(() => {
  vi.clearAllMocks();
  wallet.address = null;
  resetWalletStoreForTests();
  window.localStorage.clear();
  vi.mocked(invoiceApi.getById).mockResolvedValue({ data: pendingInvoice } as never);
  vi.mocked(invoiceApi.getPaymentInfo).mockResolvedValue({
    data: { paymentUrl: 'https://app.quittance.test/pay/inv_1' },
  } as never);
});

describe('InvoiceDetailPage seller-only edits', () => {
  it('hides edit, void and uncollectible until the seller wallet connects', async () => {
    renderWithTestCache(<InvoiceDetailPage />);
    await screen.findByText('Website redesign');

    expect(screen.queryByRole('button', { name: 'Void Invoice' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark invoice uncollectible' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save description' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'connect-other' }));
    await screen.findByRole('button', { name: 'disconnect' });
    expect(screen.queryByRole('button', { name: 'Void Invoice' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark invoice uncollectible' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save description' })).not.toBeInTheDocument();
  });

  it('lets the seller edit a pending description and hides controls after disconnect', async () => {
    vi.mocked(invoiceApi.updateDescription).mockResolvedValue({
      data: { ...pendingInvoice, description: 'Updated copy' },
    } as never);

    renderWithTestCache(<InvoiceDetailPage />);
    await screen.findByText('Website redesign');
    fireEvent.click(screen.getByRole('button', { name: 'connect-seller' }));

    expect(await screen.findByRole('button', { name: 'Void Invoice' })).toBeInTheDocument();
    const field = await screen.findByLabelText('Description');
    fireEvent.change(field, { target: { value: 'Updated copy' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save description' }));

    expect(invoiceApi.updateDescription).toHaveBeenCalledWith('inv_1', {
      sellerPublicKey: SELLER,
      description: 'Updated copy',
    });

    fireEvent.click(screen.getByRole('button', { name: 'disconnect' }));
    expect(await screen.findByRole('button', { name: 'connect-seller' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Void Invoice' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark invoice uncollectible' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save description' })).not.toBeInTheDocument();
  });

  it('asks for confirmation before marking the invoice uncollectible', async () => {
    vi.mocked(invoiceApi.markUncollectible).mockResolvedValue({
      data: { ...pendingInvoice, status: 'UNCOLLECTIBLE' },
    } as never);

    renderWithTestCache(<InvoiceDetailPage />);
    await screen.findByText('Website redesign');
    fireEvent.click(screen.getByRole('button', { name: 'connect-seller' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Mark invoice uncollectible' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(invoiceApi.markUncollectible).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(invoiceApi.markUncollectible).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Mark invoice uncollectible' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(invoiceApi.markUncollectible).toHaveBeenCalledWith('inv_1', SELLER));
  });
});
