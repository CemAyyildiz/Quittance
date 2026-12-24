import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { Keypair } from '@stellar/stellar-sdk';
import ReceiptsPage from '../receipts/page';
import { payerApi } from '@/lib/api';
import { useWalletStore } from '@/lib/store';
import { signInPayer } from '@/lib/payer-session';

const WALLET = Keypair.random().publicKey();

vi.mock('@/lib/api', () => ({
  payerApi: {
    list: vi.fn(),
    getById: vi.fn(),
  },
}));

vi.mock('@/lib/store', () => ({
  useWalletStore: vi.fn(),
}));

vi.mock('@/lib/payer-session', () => ({
  signInPayer: vi.fn(),
}));

vi.mock('@/lib/export', () => ({
  openInvoicePDF: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/components/WalletConnect', () => ({ default: () => <div>Connect wallet</div> }));
vi.mock('@/components/UserProfile', () => ({ default: () => null }));
vi.mock('@/components/NetworkBadge', () => ({ default: () => null }));
vi.mock('@/components/LoadingSpinner', () => ({ default: () => <div>Loading</div> }));

function connectWallet(publicKey: string | null) {
  vi.mocked(useWalletStore).mockReturnValue({
    connected: publicKey !== null,
    publicKey,
  } as never);
}

afterEach(() => {
  cleanup();
});

describe('ReceiptsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(signInPayer).mockResolvedValue({ account: WALLET, token: 'payer-token', expiresAt: 4_102_444_800 });
  });

  it('shows the signed-out state when no wallet is connected', () => {
    connectWallet(null);
    render(<ReceiptsPage />);

    expect(screen.getByTestId('receipts-signed-out')).toBeInTheDocument();
    expect(screen.getByText(/connect your wallet/i)).toBeInTheDocument();
    expect(payerApi.list).not.toHaveBeenCalled();
  });

  it('shows the empty state when the payer has no receipts', async () => {
    connectWallet(WALLET);
    vi.mocked(payerApi.list).mockResolvedValue({
      data: [],
      pagination: { total: 0, limit: 20, offset: 0 },
    } as never);

    render(<ReceiptsPage />);

    expect(await screen.findByTestId('receipts-empty')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /no receipts yet/i })).toBeInTheDocument();
  });

  it('lists receipts for the connected payer', async () => {
    connectWallet(WALLET);
    vi.mocked(payerApi.list).mockResolvedValue({
      data: [
        {
          id: 'inv-paid',
          status: 'PAID',
          amount: 12.5,
          assetCode: 'XLM',
          sellerName: 'Northwind Studio',
          sellerPublicKey: 'GSELLER',
          memo: 'INV-1',
          createdAt: '2026-12-01T00:00:00.000Z',
          expiresAt: '2026-12-08T00:00:00.000Z',
          payerContribution: '12.5',
          remainingAmount: '0',
        },
      ],
      pagination: { total: 1, limit: 20, offset: 0 },
    } as never);

    render(<ReceiptsPage />);

    expect(await screen.findByTestId('receipts-list')).toBeInTheDocument();
    expect(screen.getByText('Northwind Studio')).toBeInTheDocument();
    expect(screen.getByText(/download proof/i)).toBeInTheDocument();
    expect(screen.getByText('Paid')).toBeInTheDocument();
    expect(signInPayer).toHaveBeenCalledWith(WALLET);
  });

  it('offers sign-in again when the wallet declines the challenge', async () => {
    connectWallet(WALLET);
    vi.mocked(signInPayer).mockRejectedValueOnce(new Error('declined'));
    render(<ReceiptsPage />);

    expect(await screen.findByTestId('receipts-sign-in')).toBeInTheDocument();
    expect(payerApi.list).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with wallet' }));
    await waitFor(() => expect(signInPayer).toHaveBeenCalledTimes(2));
  });
});
