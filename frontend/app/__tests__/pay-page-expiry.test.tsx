import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen } from '@testing-library/react';
import { renderWithTestCache } from './test-query-provider';
import '@testing-library/jest-dom/vitest';
import PaymentPage from '../pay/[id]/page';
import { invoiceApi } from '@/lib/api';

const NOW = new Date('2026-06-15T12:00:00.000Z');
const DESTINATION = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKL';
const PAYMENT_URL = 'https://app.quittance.test/pay/inv_1';

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'inv_1' }),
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
    verify: vi.fn(),
  },
}));

vi.mock('@/lib/export', () => ({
  openInvoicePDF: vi.fn(),
  shareInvoiceByEmail: vi.fn(),
}));

vi.mock('@/lib/stellarToml', () => ({
  loadAssetIssuerDomain: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/payment-monitor', () => ({
  streamInvoicePayments: () => () => undefined,
}));

vi.mock('@/components/WalletConnect', () => ({ default: () => null }));
vi.mock('@/components/UserProfile', () => ({ default: () => null }));
vi.mock('@/components/PaymentReceipt', () => ({ default: () => null }));
vi.mock('@/components/PaymentQrCodes', () => ({ default: () => null }));
vi.mock('@/components/PaymentButton', () => ({
  default: ({ disabled }: { disabled?: boolean }) => (
    <button type="button" disabled={disabled}>
      Pay with Freighter
    </button>
  ),
}));

const pendingInvoice = {
  id: 'inv_1',
  sellerPublicKey: DESTINATION,
  amount: 12.5,
  assetCode: 'XLM',
  memo: 'INV-EXPIRY',
  status: 'PENDING',
  paymentTxHash: null,
  expiresAt: new Date(NOW.getTime() + 2_000).toISOString(),
};

function mockInvoice(overrides: Record<string, unknown> = {}) {
  vi.mocked(invoiceApi.getById).mockResolvedValue({
    data: { ...pendingInvoice, ...overrides },
  } as never);
  vi.mocked(invoiceApi.getPaymentInfo).mockResolvedValue({
    data: { paymentUrl: PAYMENT_URL },
  } as never);
}

async function renderPayPage() {
  // Fresh query cache per render (#1265), so a previous test's invoice
  // never leaks into this one.
  renderWithTestCache(<PaymentPage />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('PaymentPage countdown expiry', () => {
  it('disables pay and says the invoice expired when the countdown hits zero', async () => {
    mockInvoice();
    await renderPayPage();

    expect(screen.getByRole('button', { name: /pay with freighter/i })).toBeEnabled();
    expect(screen.getByText('Expires In')).toBeInTheDocument();
    expect(screen.queryByText('This invoice has expired.')).not.toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });

    expect(screen.getByRole('button', { name: /pay with freighter/i })).toBeDisabled();
    expect(screen.getByText('This invoice has expired.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Payment Expired' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /verify payment/i })).not.toBeInTheDocument();
  });

  it('leaves a still-pending invoice payable after reload', async () => {
    mockInvoice({
      expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(),
    });
    await renderPayPage();

    expect(screen.getByRole('button', { name: /pay with freighter/i })).toBeEnabled();
    expect(screen.getByText('Expires In')).toBeInTheDocument();
    expect(screen.queryByText('This invoice has expired.')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Payment Expired' })).not.toBeInTheDocument();
  });

  it('does not show the expiry countdown on a paid invoice', async () => {
    mockInvoice({
      status: 'PAID',
      paidAt: '2026-06-15T11:00:00.000Z',
      paymentTxHash: 'a'.repeat(64),
      expiresAt: new Date(NOW.getTime() - 1_000).toISOString(),
    });
    await renderPayPage();

    expect(screen.getByText('Payment Completed')).toBeInTheDocument();
    expect(screen.queryByText('Expires In')).not.toBeInTheDocument();
    expect(screen.queryByText('This invoice has expired.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /pay with freighter/i })).not.toBeInTheDocument();
  });
});
