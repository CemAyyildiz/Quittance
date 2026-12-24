/**
 * InvoiceCard email action (issue #1261): the owning seller has the server
 * queue the email; without SMTP on the server, or for anyone else, the card
 * keeps its mailto: fallback.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import InvoiceCard from '../InvoiceCard';
import { invoiceApi } from '@/lib/api';
import { useWalletStore } from '@/lib/store';
import { shareInvoiceByEmail } from '@/lib/export';
import { toast } from 'sonner';

vi.mock('@/lib/api', () => ({
  invoiceApi: {
    markUncollectible: vi.fn(),
    sendEmail: vi.fn(),
  },
}));

vi.mock('@/lib/export', () => ({
  openInvoicePDF: vi.fn(),
  shareInvoiceByEmail: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const SELLER = 'GSELLERFIXTURE';

const paid = {
  id: 'inv-001',
  amount: 250,
  assetCode: 'XLM',
  status: 'PAID',
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-02T00:00:00.000Z',
  memo: 'INV-1',
  sellerPublicKey: SELLER,
  customerEmail: 'client@example.com',
};

const pending = { ...paid, status: 'PENDING' };

function smtpMissing() {
  return Object.assign(new Error('Request failed'), {
    response: { status: 503, data: { code: 'SMTP_NOT_CONFIGURED' } },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  useWalletStore.setState({ status: 'connected', address: SELLER, publicKey: SELLER, connected: true, balances: [], balance: '0' });
});

afterEach(() => {
  cleanup();
  useWalletStore.setState({ status: 'disconnected', address: null, publicKey: null, connected: false, balances: [], balance: '0' });
});

describe('InvoiceCard email', () => {
  it('queues the receipt through the server for the owning seller', async () => {
    const onUpdated = vi.fn();
    vi.mocked(invoiceApi.sendEmail).mockResolvedValue({
      success: true,
      data: { messageId: 'm1', template: 'receipt', status: 'queued', duplicate: false },
    });
    render(<InvoiceCard invoice={paid} onUpdated={onUpdated} />);

    fireEvent.click(screen.getByRole('button', { name: 'Email payment proof' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Email queued'));
    expect(invoiceApi.sendEmail).toHaveBeenCalledWith('inv-001', {
      sellerPublicKey: SELLER,
      template: 'receipt',
    });
    expect(shareInvoiceByEmail).not.toHaveBeenCalled();
    expect(onUpdated).toHaveBeenCalled();
  });

  it('falls back to mailto when the server has no SMTP', async () => {
    vi.mocked(invoiceApi.sendEmail).mockRejectedValue(smtpMissing());
    render(<InvoiceCard invoice={paid} />);
    fireEvent.click(screen.getByRole('button', { name: 'Email payment proof' }));
    await waitFor(() => expect(shareInvoiceByEmail).toHaveBeenCalledTimes(1));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows the reason instead of opening mail for other refusals', async () => {
    vi.mocked(invoiceApi.sendEmail).mockRejectedValue({
      response: { status: 409, data: { code: 'RECIPIENT_SUPPRESSED' } },
    });
    render(<InvoiceCard invoice={paid} />);
    fireEvent.click(screen.getByRole('button', { name: 'Email payment proof' }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('This customer has unsubscribed from your emails.'),
    );
    expect(shareInvoiceByEmail).not.toHaveBeenCalled();
  });

  it('says so when the same email was already sent', async () => {
    vi.mocked(invoiceApi.sendEmail).mockResolvedValue({
      success: true,
      data: { messageId: 'm1', template: 'receipt', status: 'sent', duplicate: true },
    });
    render(<InvoiceCard invoice={paid} />);
    fireEvent.click(screen.getByRole('button', { name: 'Email payment proof' }));
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('This email was already sent'));
  });

  it('keeps mailto for anyone but the owning seller', () => {
    useWalletStore.setState({ status: 'connected', address: 'GSOMEONEELSE', publicKey: 'GSOMEONEELSE', connected: true, balances: [], balance: '0' });
    render(<InvoiceCard invoice={paid} />);
    fireEvent.click(screen.getByRole('button', { name: 'Email payment proof' }));
    expect(shareInvoiceByEmail).toHaveBeenCalledTimes(1);
    expect(invoiceApi.sendEmail).not.toHaveBeenCalled();
  });

  it('lets the seller email a pending invoice to the customer', async () => {
    vi.mocked(invoiceApi.sendEmail).mockResolvedValue({
      success: true,
      data: { messageId: 'm2', template: 'invoice_issued', status: 'queued', duplicate: false },
    });
    render(<InvoiceCard invoice={pending} />);
    fireEvent.click(screen.getByRole('button', { name: 'Email invoice to customer' }));
    await waitFor(() =>
      expect(invoiceApi.sendEmail).toHaveBeenCalledWith('inv-001', {
        sellerPublicKey: SELLER,
        template: 'invoice_issued',
      }),
    );
  });

  it('offers no pending-invoice email without a customer email or to other wallets', () => {
    render(<InvoiceCard invoice={{ ...pending, customerEmail: undefined }} />);
    expect(screen.queryByRole('button', { name: 'Email invoice to customer' })).not.toBeInTheDocument();
    cleanup();
    useWalletStore.setState({ status: 'connected', address: 'GSOMEONEELSE', publicKey: 'GSOMEONEELSE', connected: true, balances: [], balance: '0' });
    render(<InvoiceCard invoice={pending} />);
    expect(screen.queryByRole('button', { name: 'Email invoice to customer' })).not.toBeInTheDocument();
  });

  it('shows the delivery summary to the seller only', () => {
    const invoice = {
      ...paid,
      emailDelivery: { lastTemplate: 'receipt' as const, lastStatus: 'failed' as const, queued: 0, failed: 1 },
    };
    render(<InvoiceCard invoice={invoice} />);
    expect(screen.getByTestId('email-delivery')).toHaveTextContent('Receipt email failed');
    cleanup();
    useWalletStore.setState({ status: 'connected', address: 'GSOMEONEELSE', publicKey: 'GSOMEONEELSE', connected: true, balances: [], balance: '0' });
    render(<InvoiceCard invoice={invoice} />);
    expect(screen.queryByTestId('email-delivery')).not.toBeInTheDocument();
  });
});
