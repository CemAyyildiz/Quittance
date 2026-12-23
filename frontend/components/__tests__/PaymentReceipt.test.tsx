import { describe, it, expect, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import PaymentReceipt from '../PaymentReceipt';
import { copyToClipboard } from '@/lib/utils';
import { openInvoicePDF } from '@/lib/export';

vi.mock('@/lib/utils', async () => {
  const actual = await vi.importActual<typeof import('@/lib/utils')>('@/lib/utils');
  return { ...actual, copyToClipboard: vi.fn() };
});

vi.mock('@/lib/export', async () => {
  const actual = await vi.importActual<typeof import('@/lib/export')>('@/lib/export');
  return { ...actual, openInvoicePDF: vi.fn(), shareInvoiceByEmail: vi.fn() };
});

const baseInvoice = {
  id: 'inv-fixture-001',
  status: 'PAID',
  amount: '125.5000000',
  assetCode: 'USDC',
  paidAt: '2026-01-15T10:30:00.000Z',
  description: 'Consulting services',
  sellerPublicKey: 'GSELLERPUBLICKEYFIXTUREAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  payerPublicKey: 'GPAYERPUBLICKEYFIXTUREAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  paymentTxHash: 'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00',
  memo: 'INV-FIXTURE-001',
};

describe('PaymentReceipt', () => {
  it('copies only the full payment transaction hash', async () => {
    vi.mocked(copyToClipboard).mockResolvedValueOnce(true);
    render(<PaymentReceipt invoice={baseInvoice} />);

    expect(screen.getByText(baseInvoice.paymentTxHash)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Copy hash' }));

    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith(baseInvoice.paymentTxHash));
    expect(screen.getByRole('button', { name: 'Hash copied' })).toBeInTheDocument();
  });

  it('keeps the hash visible when copying fails', async () => {
    vi.mocked(copyToClipboard).mockResolvedValueOnce(false);
    render(<PaymentReceipt invoice={baseInvoice} />);

    fireEvent.click(screen.getByRole('button', { name: 'Copy hash' }));

    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith(baseInvoice.paymentTxHash));
    expect(screen.getByText(baseInvoice.paymentTxHash)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Copy hash' })).toBeInTheDocument();
  });

  it('does not show a hash control or paid receipt for a pending invoice', () => {
    render(<PaymentReceipt invoice={{ ...baseInvoice, status: 'PENDING' }} />);

    expect(screen.queryByRole('button', { name: 'Copy hash' })).not.toBeInTheDocument();
    expect(screen.queryByText('Payment Confirmed')).not.toBeInTheDocument();
  });

  it('does not present an invalid payment hash as paid', () => {
    render(<PaymentReceipt invoice={{ ...baseInvoice, paymentTxHash: 'invalid-hash' }} />);

    expect(screen.queryByRole('button', { name: 'Copy hash' })).not.toBeInTheDocument();
    expect(screen.queryByText('Payment Confirmed')).not.toBeInTheDocument();
  });

  it('renders the transaction hash link to the Stellar explorer', () => {
    const html = renderToStaticMarkup(<PaymentReceipt invoice={baseInvoice} />);
    expect(html).toContain(`/tx/${baseInvoice.paymentTxHash}`);
    expect(html).toContain('View on Stellar Explorer');
  });

  it('renders the formatted paid amount and asset code', () => {
    const html = renderToStaticMarkup(<PaymentReceipt invoice={baseInvoice} />);
    expect(html).toContain('125.5000000');
    expect(html).toContain('USDC');
  });

  it('renders the memo field', () => {
    const html = renderToStaticMarkup(<PaymentReceipt invoice={baseInvoice} />);
    expect(html).toContain(baseInvoice.memo);
  });

  it('renders the transaction hash text and payer/recipient addresses', () => {
    const html = renderToStaticMarkup(<PaymentReceipt invoice={baseInvoice} />);
    expect(html).toContain(baseInvoice.paymentTxHash);
    expect(html).toContain(baseInvoice.payerPublicKey);
    expect(html).toContain(baseInvoice.sellerPublicKey);
  });

  it('omits the payer address block when payerPublicKey is absent', () => {
    const html = renderToStaticMarkup(
      <PaymentReceipt invoice={{ ...baseInvoice, payerPublicKey: undefined }} />,
    );
    expect(html).not.toContain('From (Payer Address)');
  });

  it('shows the Email Proof action only when a customer email is present', () => {
    const withoutEmail = renderToStaticMarkup(<PaymentReceipt invoice={baseInvoice} />);
    expect(withoutEmail).not.toContain('Email Proof');

    const withEmail = renderToStaticMarkup(
      <PaymentReceipt invoice={{ ...baseInvoice, customerEmail: 'client@example.com' }} />,
    );
    expect(withEmail).toContain('Email Proof');
  });

  it('hides private contacts and email actions in the public receipt', () => {
    const html = renderToStaticMarkup(
      <PaymentReceipt
        invoice={{
          ...baseInvoice,
          customerEmail: 'client@example.com',
          sellerEmail: 'seller@example.com',
        }}
        showPrivateContacts={false}
      />,
    );

    expect(html).not.toContain('client@example.com');
    expect(html).not.toContain('seller@example.com');
    expect(html).not.toContain('Email Proof');
  });

  it('disables Email Proof unless the seller wallet is connected', () => {
    render(
      <PaymentReceipt
        invoice={{ ...baseInvoice, customerEmail: 'client@example.com' }}
      />,
    );

    expect(screen.getByRole('button', { name: 'Email Proof' })).toBeDisabled();
  });

  it('shows the Download Proof action with and without a customer email', () => {
    const withoutEmail = renderToStaticMarkup(
      <PaymentReceipt invoice={baseInvoice} userWallet={baseInvoice.sellerPublicKey} />,
    );
    expect(withoutEmail).toContain('Download Proof');

    const withEmail = renderToStaticMarkup(
      <PaymentReceipt
        invoice={{ ...baseInvoice, customerEmail: 'client@example.com' }}
        userWallet={baseInvoice.sellerPublicKey}
      />,
    );
    expect(withEmail).toContain('Download Proof');
  });

  it('hides proof actions when seller access is unavailable', () => {
    const html = renderToStaticMarkup(
      <PaymentReceipt
        invoice={{ ...baseInvoice, customerEmail: 'client@example.com' }}
        showProofActions={false}
      />,
    );
    expect(html).not.toContain('Download Proof');
    expect(html).not.toContain('Email Proof');
    expect(html).not.toContain('Download TXT receipt');
    expect(html).toContain('Payment Receipt');
  });

  it('disables proof downloads until the seller wallet is connected', () => {
    render(<PaymentReceipt invoice={baseInvoice} />);

    expect(screen.getByRole('button', { name: 'Download Proof' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Download TXT receipt' })).toBeDisabled();
    expect(screen.getByText(/connect the seller wallet with freighter/i)).toBeInTheDocument();
  });

  it('explains when a different wallet is connected', () => {
    render(<PaymentReceipt invoice={baseInvoice} userWallet="GOTHERWALLET" />);

    expect(screen.getByRole('button', { name: 'Download Proof' })).toBeDisabled();
    expect(screen.getByText(/belongs to another wallet/i)).toBeInTheDocument();
  });

  it('enables proof downloads for the seller wallet regardless of address casing', () => {
    render(
      <PaymentReceipt
        invoice={baseInvoice}
        userWallet={baseInvoice.sellerPublicKey.toLowerCase()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Download Proof' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Download TXT receipt' })).toBeEnabled();
  });

  it('does not offer Download Proof for an unpaid invoice', () => {
    const html = renderToStaticMarkup(
      <PaymentReceipt invoice={{ ...baseInvoice, status: 'PENDING' }} />,
    );
    expect(html).not.toContain('Download Proof');
  });

  it('lets the seller opt in to include the customer email on that PDF download', () => {
    vi.mocked(openInvoicePDF).mockClear();
    render(
      <PaymentReceipt
        invoice={{ ...baseInvoice, customerEmail: 'client@example.com' }}
        userWallet={baseInvoice.sellerPublicKey}
      />,
    );

    const optIn = screen.getByRole('checkbox', {
      name: 'Include customer email in this PDF',
    });
    expect(optIn).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Download Proof' }));
    expect(openInvoicePDF).toHaveBeenCalledWith(
      expect.objectContaining({ customerEmail: 'client@example.com' }),
      expect.objectContaining({ includeCustomerEmail: false }),
    );

    fireEvent.click(optIn);
    fireEvent.click(screen.getByRole('button', { name: 'Download Proof' }));
    expect(openInvoicePDF).toHaveBeenLastCalledWith(
      expect.objectContaining({ customerEmail: 'client@example.com' }),
      expect.objectContaining({ includeCustomerEmail: true }),
    );
  });

  it('does not offer the customer email opt-in on a public pay-page receipt', () => {
    const html = renderToStaticMarkup(
      <PaymentReceipt
        invoice={{ ...baseInvoice, customerEmail: 'client@example.com' }}
        showPrivateContacts={false}
        showProofActions={false}
      />,
    );

    expect(html).not.toContain('Include customer email in this PDF');
    expect(html).not.toContain('Download Proof');
    expect(html).not.toContain('client@example.com');
  });
});
