import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import InvoiceDetailPage from '../invoice/[id]/page';
import { invoiceApi } from '@/lib/api';

const SELLER = 'GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V';
const OTHER = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKL';

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'inv_1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn() },
}));

vi.mock('@/lib/api', () => ({
  invoiceApi: {
    getById: vi.fn(),
    getPaymentInfo: vi.fn(),
    cancel: vi.fn(),
    markUncollectible: vi.fn(),
    updateDescription: vi.fn(),
  },
}));

vi.mock('@/lib/export', () => ({ openInvoicePDF: vi.fn() }));
vi.mock('@/lib/anchor', () => ({ submitAnchorTransaction: vi.fn() }));
vi.mock('@/components/WalletConnect', () => ({
  default: ({ onConnect }: { onConnect?: (publicKey: string) => void }) => (
    <div>
      <button type="button" onClick={() => onConnect?.(SELLER)}>
        connect-seller
      </button>
      <button type="button" onClick={() => onConnect?.(OTHER)}>
        connect-other
      </button>
    </div>
  ),
}));
vi.mock('@/components/UserProfile', () => ({
  default: ({ onDisconnect }: { onDisconnect?: () => void }) => (
    <button type="button" onClick={() => onDisconnect?.()}>
      disconnect
    </button>
  ),
}));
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

function mockInvoice() {
  vi.mocked(invoiceApi.getById).mockResolvedValue({ data: pendingInvoice } as never);
  vi.mocked(invoiceApi.getPaymentInfo).mockResolvedValue({
    data: { paymentUrl: 'https://app.quittance.test/pay/inv_1' },
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockInvoice();
});

describe('InvoiceDetailPage seller-only edits', () => {
  it('hides edit, void, and uncollectible until the seller wallet connects', async () => {
    render(<InvoiceDetailPage />);
    await screen.findByText('Website redesign');

    expect(screen.queryByRole('button', { name: 'Void Invoice' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark uncollectible' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save description' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'connect-other' }));
    await screen.findByRole('button', { name: 'disconnect' });
    expect(screen.queryByRole('button', { name: 'Void Invoice' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark uncollectible' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save description' })).not.toBeInTheDocument();
  });

  it('lets the seller edit a pending description and hides controls after disconnect', async () => {
    vi.mocked(invoiceApi.updateDescription).mockResolvedValue({
      data: { ...pendingInvoice, description: 'Updated copy' },
    } as never);

    render(<InvoiceDetailPage />);
    await screen.findByText('Website redesign');
    fireEvent.click(screen.getByRole('button', { name: 'connect-seller' }));

    expect(await screen.findByRole('button', { name: 'Void Invoice' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark uncollectible' })).toBeInTheDocument();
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
    expect(screen.queryByRole('button', { name: 'Mark uncollectible' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save description' })).not.toBeInTheDocument();
  });
});
