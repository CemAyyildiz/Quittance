import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { renderWithTestCache } from './test-query-provider';
import '@testing-library/jest-dom/vitest';
import PaymentPage from '../pay/[id]/page';
import { invoiceApi } from '@/lib/api';

const paramsState = { id: 'inv_1' };

vi.mock('next/navigation', () => ({
  useParams: () => paramsState,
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
  default: () => <button type="button">Pay with Freighter</button>,
}));

const DESTINATION = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJKL';

const validInvoice = {
  id: 'inv_1',
  sellerPublicKey: DESTINATION,
  amount: 12.5,
  assetCode: 'XLM',
  memo: 'INV-VALID',
  status: 'PENDING',
  paymentTxHash: null,
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
};

const otherInvoice = {
  ...validInvoice,
  id: 'inv_other',
  amount: 99,
  memo: 'OTHER-MEMO',
};

beforeEach(() => {
  vi.clearAllMocks();
  paramsState.id = 'inv_1';
});

describe('PaymentPage unknown pay link', () => {
  it('says the invoice was not found and renders no pay control', async () => {
    vi.mocked(invoiceApi.getById).mockRejectedValue({
      response: { status: 404, data: { code: 'INVOICE_NOT_FOUND', error: 'Invoice not found' } },
    });
    vi.mocked(invoiceApi.getPaymentInfo).mockRejectedValue({
      response: { status: 404, data: { code: 'INVOICE_NOT_FOUND' } },
    });

    renderWithTestCache(<PaymentPage />);

    expect(await screen.findByText('Invoice Not Found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /pay with freighter/i })).not.toBeInTheDocument();
    expect(screen.queryByText('INV-VALID')).not.toBeInTheDocument();
    expect(screen.queryByText('12.5')).not.toBeInTheDocument();
  });

  it('keeps a network failure distinct from a missing invoice', async () => {
    vi.mocked(invoiceApi.getById).mockRejectedValue(new Error('Network Error'));
    vi.mocked(invoiceApi.getPaymentInfo).mockRejectedValue(new Error('Network Error'));

    renderWithTestCache(<PaymentPage />);

    expect(await screen.findByText('Could not load invoice')).toBeInTheDocument();
    expect(screen.queryByText('Invoice Not Found')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /pay with freighter/i })).not.toBeInTheDocument();
  });

  it('loads a valid pay link', async () => {
    vi.mocked(invoiceApi.getById).mockResolvedValue({ data: validInvoice } as never);
    vi.mocked(invoiceApi.getPaymentInfo).mockResolvedValue({
      data: { paymentUrl: 'https://app.quittance.test/pay/inv_1' },
    } as never);

    renderWithTestCache(<PaymentPage />);

    expect(await screen.findByRole('button', { name: /pay with freighter/i })).toBeInTheDocument();
    expect(screen.getByText('INV-VALID')).toBeInTheDocument();
    expect(screen.queryByText('Invoice Not Found')).not.toBeInTheDocument();
  });

  it('does not keep another invoice amount or memo after the id changes', async () => {
    vi.mocked(invoiceApi.getById).mockImplementation(async (id: string) => {
      if (id === 'inv_other') return { data: otherInvoice } as never;
      return { data: validInvoice } as never;
    });
    vi.mocked(invoiceApi.getPaymentInfo).mockResolvedValue({
      data: { paymentUrl: 'https://app.quittance.test/pay/inv_1' },
    } as never);

    const view = renderWithTestCache(<PaymentPage />);
    expect(await screen.findByText('INV-VALID')).toBeInTheDocument();

    paramsState.id = 'missing';
    vi.mocked(invoiceApi.getById).mockRejectedValue({ response: { status: 404 } });
    vi.mocked(invoiceApi.getPaymentInfo).mockRejectedValue({ response: { status: 404 } });
    view.rerenderWithTestCache(<PaymentPage />);

    expect(await screen.findByText('Invoice Not Found')).toBeInTheDocument();
    expect(screen.queryByText('INV-VALID')).not.toBeInTheDocument();
    expect(screen.queryByText('12.5')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /pay with freighter/i })).not.toBeInTheDocument();
  });
});
