import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import InvoiceDetailPage from '../invoice/[id]/page';
import { invoiceApi } from '@/lib/api';
import { claimClaimableBalance, sendPayment } from '@/lib/stellar';

const SELLER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const PAYER = 'GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V';
const PAYMENT_HASH = 'a'.repeat(64);
const REFUND_HASH = 'b'.repeat(64);

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'inv_1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/api', () => ({
  invoiceEventsUrl: () => null,
  invoiceApi: {
    getById: vi.fn(),
    getPaymentInfo: vi.fn(),
    refund: vi.fn(),
    verifyClaimable: vi.fn(),
  },
}));

vi.mock('@/lib/stellar', () => ({
  sendPayment: vi.fn(),
  claimClaimableBalance: vi.fn(),
  sendRefundClaimableBalance: vi.fn(),
}));
vi.mock('@/lib/export', () => ({ openInvoicePDF: vi.fn() }));
vi.mock('@/lib/anchor', () => ({ submitAnchorTransaction: vi.fn() }));
vi.mock('@/lib/useCountdown', () => ({ useCountdown: () => null }));
vi.mock('@/lib/useInvoiceEvents', () => ({ useInvoiceEvents: vi.fn() }));
vi.mock('@/components/WalletConnect', () => ({
  default: ({ onConnect }: { onConnect?: (_address: string) => void }) => (
    <button type="button" onClick={() => onConnect?.(SELLER)}>connect-wallet</button>
  ),
}));
vi.mock('@/components/UserProfile', () => ({ default: () => null }));
vi.mock('@/components/PaymentReceipt', () => ({ default: () => null }));
vi.mock('@/components/PaymentQrCodes', () => ({ default: () => null }));
vi.mock('@/components/PaymentStatus', () => ({ default: () => null }));
vi.mock('@/components/StatusHistory', () => ({ default: () => null }));

const invoice = {
  id: 'inv_1',
  sellerPublicKey: SELLER,
  amount: 12.5,
  assetCode: 'XLM',
  memo: 'INV-1',
  refundReference: 'QRF-0123456789abcdef01234567',
  status: 'PAID',
  paymentTxHash: PAYMENT_HASH,
  payerPublicKey: PAYER,
  payments: [{ txHash: PAYMENT_HASH, payerPublicKey: PAYER, amount: '12.5' }],
  refunds: [],
  refundedAmount: '0',
  paidAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
};

describe('invoice refund flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invoiceApi.getById).mockResolvedValue({ data: invoice } as never);
    vi.mocked(invoiceApi.getPaymentInfo).mockResolvedValue({ data: {} } as never);
    vi.mocked(sendPayment).mockResolvedValue(REFUND_HASH);
    vi.mocked(invoiceApi.refund).mockResolvedValue({
      data: { ...invoice, status: 'PARTIALLY_REFUNDED', refundedAmount: '5' },
    } as never);
    vi.mocked(claimClaimableBalance).mockResolvedValue(REFUND_HASH);
    vi.mocked(invoiceApi.verifyClaimable).mockResolvedValue({ data: {} } as never);
  });

  it('builds, signs, submits, and verifies a partial refund for the selected payment', async () => {
    render(<InvoiceDetailPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'connect-wallet' }));

    fireEvent.change(await screen.findByRole('spinbutton', { name: 'Refund amount' }), {
      target: { value: '5' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Build, sign, and verify refund' }));

    await waitFor(() => {
      expect(sendPayment).toHaveBeenCalledWith(
        PAYER,
        '5',
        invoice.refundReference,
        'XLM',
        undefined,
      );
      expect(invoiceApi.refund).toHaveBeenCalledWith('inv_1', {
        sellerPublicKey: SELLER,
        refundTxHash: REFUND_HASH,
        paymentTxHash: PAYMENT_HASH,
        refundAmount: '5',
      });
    });
  });

  it('lets the seller claim a claimable balance and verifies the claim', async () => {
    vi.mocked(invoiceApi.getById).mockResolvedValue({
      data: {
        ...invoice,
        status: 'CLAIMABLE',
        claimableBalanceId: 'balance-1',
        claimableReclaimAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      },
    } as never);
    render(<InvoiceDetailPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'connect-wallet' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Claim funds' }));

    await waitFor(() => {
      expect(claimClaimableBalance).toHaveBeenCalledWith('balance-1', 'XLM', undefined);
      expect(invoiceApi.verifyClaimable).toHaveBeenCalledWith('inv_1', REFUND_HASH, SELLER);
    });
  });
});
