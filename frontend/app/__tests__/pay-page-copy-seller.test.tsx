import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { renderWithTestCache } from './test-query-provider';
import '@testing-library/jest-dom/vitest';
import PaymentPage from '../pay/[id]/page';
import { invoiceApi } from '@/lib/api';

const DESTINATION = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'inv_copy_1' }),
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

vi.mock('@/components/WalletConnect', () => ({ default: () => null }));
vi.mock('@/components/UserProfile', () => ({ default: () => null }));
vi.mock('@/components/PaymentButton', () => ({
  default: () => <div data-testid="freighter-pay" />,
}));
vi.mock('@/components/PaymentReceipt', () => ({ default: () => null }));
vi.mock('@/components/PaymentQrCodes', () => ({
  default: () => <div data-testid="qr-codes" />,
}));
vi.mock('@/lib/stellarToml', () => ({
  loadAssetIssuerDomain: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/payment-monitor', () => ({
  streamInvoicePayments: vi.fn(() => () => {}),
}));

describe('Pay page copy full seller address (#1166)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (invoiceApi.getById as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {
        id: 'inv_copy_1',
        sellerPublicKey: DESTINATION,
        amount: 25,
        assetCode: 'XLM',
        memo: 'INV-COPY-1',
        status: 'PENDING',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        originalExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        expiryExtended: false,
        payments: [],
        receivedAmount: '0',
        remainingAmount: '25',
      },
    });
    (invoiceApi.getPaymentInfo as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      data: {
        qrCode: 'data:image/png;base64,AA==',
        stellarQrCode: 'data:image/png;base64,AA==',
        stellarPaymentUri: `web+stellar:pay?destination=${DESTINATION}&amount=25&memo=INV-COPY-1`,
      },
    });
  });

  it('displays shortened seller address and copies full 56-char key to clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    renderWithTestCache(<PaymentPage />);

    const shortEl = await screen.findByTestId('seller-address-short');
    expect(shortEl).toHaveTextContent('GC4VWBK5...7VYLU6FL');
    expect(shortEl).toHaveAttribute('title', DESTINATION);

    const copyBtn = screen.getByTestId('copy-seller-address');
    fireEvent.click(copyBtn);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(DESTINATION);
    });
  });

  it('keeps visible seller address intact when clipboard write fails', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('Clipboard blocked'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    renderWithTestCache(<PaymentPage />);

    const shortEl = await screen.findByTestId('seller-address-short');
    fireEvent.click(screen.getByTestId('copy-seller-address'));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(DESTINATION);
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(DESTINATION);
    writeText.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByTestId('copy-seller-address'));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(shortEl).toBeVisible();
    expect(shortEl).toHaveTextContent('GC4VWBK5...7VYLU6FL');
  });
});
