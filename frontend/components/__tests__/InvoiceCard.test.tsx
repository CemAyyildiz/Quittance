import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import InvoiceCard from '../InvoiceCard';
import { invoiceApi } from '@/lib/api';
import { useWalletStore } from '@/lib/store';

vi.mock('@/lib/api', () => ({
  invoiceApi: {
    markUncollectible: vi.fn(),
  },
}));

const SELLER = 'GSELLERFIXTURE';

const sampleInvoice = {
  id: 'inv-001',
  amount: 250,
  assetCode: 'XLM',
  status: 'PENDING',
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-02T00:00:00.000Z',
  memo: 'INV-1A2B3C-D4E5F6GH',
  sellerPublicKey: SELLER,
};

describe('InvoiceCard', () => {
  beforeEach(() => {
    useWalletStore.setState({ status: 'disconnected', address: null, publicKey: null, connected: false, balances: [], balance: '0' });
    vi.mocked(invoiceApi.markUncollectible).mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    useWalletStore.setState({ status: 'disconnected', address: null, publicKey: null, connected: false, balances: [], balance: '0' });
  });

  it('renders amount, memo, and status', () => {
    // InvoiceCard reads window.location.origin during render to build the
    // payment link; the suite runs under environment: 'node' (see
    // vitest.config.ts), so stub just enough of `window` for this render.
    vi.stubGlobal('window', { location: { origin: 'https://example.com' } });

    const html = renderToStaticMarkup(<InvoiceCard invoice={sampleInvoice} />);

    expect(html).toContain('250');
    expect(html).toContain('XLM');
    expect(html).toContain(sampleInvoice.memo);
    expect(html).toContain('Pending');
  });

  // The two icon-only controls are the card's only unlabeled buttons, so their
  // accessible names are asserted through the rendered DOM rather than markup.
  it('exposes the copy control as "Copy invoice link" while the invoice is pending', () => {
    render(<InvoiceCard invoice={sampleInvoice} />);

    expect(screen.getByRole('button', { name: 'Copy invoice link' })).toBeInTheDocument();
  });

  it('exposes the email control as "Email payment proof" for a paid invoice with a customer email', () => {
    render(
      <InvoiceCard
        invoice={{ ...sampleInvoice, status: 'PAID', customerEmail: 'client@example.com' }}
      />,
    );

    expect(screen.getByRole('button', { name: 'Email payment proof' })).toBeInTheDocument();
  });

  it('does not expose either icon-only control when its action is unavailable', () => {
    render(<InvoiceCard invoice={{ ...sampleInvoice, status: 'PAID', customerEmail: undefined }} />);

    expect(screen.queryByRole('button', { name: 'Copy invoice link' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Email payment proof' })).not.toBeInTheDocument();
  });

  it('hides the uncollectible action until the owning seller is connected', () => {
    render(<InvoiceCard invoice={sampleInvoice} />);
    expect(screen.queryByRole('button', { name: 'Mark invoice uncollectible' })).not.toBeInTheDocument();
  });

  it('asks for confirmation before marking a pending invoice uncollectible', () => {
    useWalletStore.setState({ status: 'connected', address: SELLER, publicKey: SELLER, connected: true, balances: [], balance: '0' });
    render(<InvoiceCard invoice={sampleInvoice} />);

    fireEvent.click(screen.getByRole('button', { name: 'Mark invoice uncollectible' }));

    expect(screen.getByRole('dialog', { name: 'Mark invoice uncollectible?' })).toBeInTheDocument();
    expect(invoiceApi.markUncollectible).not.toHaveBeenCalled();
  });

  it('leaves the invoice pending when confirmation is cancelled', () => {
    useWalletStore.setState({ status: 'connected', address: SELLER, publicKey: SELLER, connected: true, balances: [], balance: '0' });
    render(<InvoiceCard invoice={sampleInvoice} />);

    fireEvent.click(screen.getByRole('button', { name: 'Mark invoice uncollectible' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel marking invoice uncollectible' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(invoiceApi.markUncollectible).not.toHaveBeenCalled();
    expect(screen.getByText('Pending')).toBeInTheDocument();
  });

  it('stores UNCOLLECTIBLE after the seller confirms', async () => {
    useWalletStore.setState({ status: 'connected', address: SELLER, publicKey: SELLER, connected: true, balances: [], balance: '0' });
    vi.mocked(invoiceApi.markUncollectible).mockResolvedValue({
      success: true,
      data: { ...sampleInvoice, status: 'UNCOLLECTIBLE' },
    } as never);
    const onUpdated = vi.fn();
    render(<InvoiceCard invoice={sampleInvoice} onUpdated={onUpdated} />);

    fireEvent.click(screen.getByRole('button', { name: 'Mark invoice uncollectible' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm marking invoice uncollectible' }));

    await waitFor(() => {
      expect(invoiceApi.markUncollectible).toHaveBeenCalledWith(sampleInvoice.id, SELLER);
    });
    expect(onUpdated).toHaveBeenCalledTimes(1);
  });

  it('does not offer uncollectible for a paid invoice', () => {
    useWalletStore.setState({ status: 'connected', address: SELLER, publicKey: SELLER, connected: true, balances: [], balance: '0' });
    render(<InvoiceCard invoice={{ ...sampleInvoice, status: 'PAID' }} />);

    expect(screen.queryByRole('button', { name: 'Mark invoice uncollectible' })).not.toBeInTheDocument();
    expect(invoiceApi.markUncollectible).not.toHaveBeenCalled();
  });
});
