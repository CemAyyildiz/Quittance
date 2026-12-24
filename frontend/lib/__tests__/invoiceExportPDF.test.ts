/**
 * Proof PDF download (issues #989, #1262): the frontend no longer renders the
 * proof. It downloads the PDF the server renders from its stored invoice and
 * saves it under the buildProofPdfFilename name.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@/lib/api', () => ({
  invoiceApi: {
    downloadProofPdf: vi.fn(),
    createProofLink: vi.fn(),
  },
  apiAbsoluteUrl: (path: string) => `https://api.example${path}`,
}));

import { invoiceApi } from '@/lib/api';
import {
  createPayerProofLink,
  hasProofPdf,
  openInvoicePDF,
  proofDownloadErrorMessage,
  proofPdfCustomerEmail,
} from '../export';

const SELLER = 'GTEST1XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';

const paidInvoice = {
  id: 'test-invoice-123',
  network: 'TESTNET',
  amount: 100.5,
  assetCode: 'XLM',
  memo: 'TEST-MEMO-001',
  status: 'PAID',
  paymentTxHash: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
  sellerPublicKey: SELLER,
  payerPublicKey: 'GPAYER1XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  customerName: 'Test Customer',
  customerEmail: 'customer@example.com',
  createdAt: '2024-01-01T00:00:00Z',
  expiresAt: '2024-01-08T00:00:00Z',
  paidAt: '2024-01-02T12:00:00Z',
};

describe('openInvoicePDF', () => {
  let anchor: HTMLAnchorElement;
  let click: ReturnType<typeof vi.fn>;
  const blob = new Blob(['%PDF-1.7'], { type: 'application/pdf' });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(invoiceApi.downloadProofPdf).mockResolvedValue(blob);
    URL.createObjectURL = vi.fn(() => 'blob:proof');
    URL.revokeObjectURL = vi.fn();
    click = vi.fn();
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const element = createElement(tag);
      if (tag === 'a') {
        anchor = element as HTMLAnchorElement;
        anchor.click = click;
      }
      return element;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('downloads the server-rendered proof for the owning seller', async () => {
    await openInvoicePDF(paidInvoice as any, { sellerPublicKey: SELLER });

    expect(invoiceApi.downloadProofPdf).toHaveBeenCalledWith('test-invoice-123', {
      sellerPublicKey: SELLER,
      includeCustomerEmail: undefined,
    });
    expect(URL.createObjectURL).toHaveBeenCalledWith(blob);
    expect(click).toHaveBeenCalledTimes(1);
    expect(anchor.href).toBe('blob:proof');
    expect(document.body.contains(anchor)).toBe(false);

    vi.runAllTimers();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:proof');
  });

  it('keeps the proof filename convention', async () => {
    await openInvoicePDF({ ...paidInvoice, invoiceNumber: 'INV-99' } as any, { sellerPublicKey: SELLER });
    expect(anchor.download).toBe('invoice-proof-INV-99-2024-01-02.pdf');

    await openInvoicePDF(paidInvoice as any, { sellerPublicKey: SELLER });
    expect(anchor.download).toBe('invoice-proof-test-invoice-123-2024-01-02.pdf');
  });

  it('passes the customer email opt-in through', async () => {
    await openInvoicePDF(paidInvoice as any, { sellerPublicKey: SELLER, includeCustomerEmail: true });
    expect(invoiceApi.downloadProofPdf).toHaveBeenCalledWith('test-invoice-123', {
      sellerPublicKey: SELLER,
      includeCustomerEmail: true,
    });
  });

  it('is available for refunded invoices, not for unpaid ones', async () => {
    await openInvoicePDF({ ...paidInvoice, status: 'REFUNDED' } as any, { sellerPublicKey: SELLER });
    expect(invoiceApi.downloadProofPdf).toHaveBeenCalledTimes(1);

    await expect(
      openInvoicePDF({ ...paidInvoice, status: 'PENDING' } as any, { sellerPublicKey: SELLER }),
    ).rejects.toThrow('PDF proof is only available for paid invoices');
    expect(hasProofPdf({ status: 'EXPIRED' })).toBe(false);
  });

  it('refuses anyone but the owning seller without calling the API', async () => {
    await expect(openInvoicePDF(paidInvoice as any)).rejects.toThrow('Only the invoice owner');
    await expect(openInvoicePDF(paidInvoice as any, { sellerPublicKey: 'GOTHER' })).rejects.toThrow();
    expect(invoiceApi.downloadProofPdf).not.toHaveBeenCalled();
  });

  it('propagates API failures and saves nothing', async () => {
    vi.mocked(invoiceApi.downloadProofPdf).mockRejectedValue({ response: { status: 503 } });
    await expect(openInvoicePDF(paidInvoice as any, { sellerPublicKey: SELLER })).rejects.toEqual({
      response: { status: 503 },
    });
    expect(click).not.toHaveBeenCalled();
  });
});

describe('createPayerProofLink', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks the server for a signed link as the owning seller', async () => {
    vi.mocked(invoiceApi.createProofLink).mockResolvedValue({
      success: true,
      data: { token: 't', path: '/api/invoices/test-invoice-123/proof.pdf?token=t', expiresAt: '2024-01-09T00:00:00.000Z' },
    });
    const link = await createPayerProofLink(paidInvoice, SELLER);
    expect(invoiceApi.createProofLink).toHaveBeenCalledWith('test-invoice-123', { sellerPublicKey: SELLER });
    expect(link).toEqual({
      url: 'https://api.example/api/invoices/test-invoice-123/proof.pdf?token=t',
      expiresAt: '2024-01-09T00:00:00.000Z',
    });
  });

  it('prefers the absolute URL the server returns', async () => {
    vi.mocked(invoiceApi.createProofLink).mockResolvedValue({
      success: true,
      data: { token: 't', path: '/p', url: 'https://public.example/p', expiresAt: 'x' },
    });
    expect((await createPayerProofLink(paidInvoice, SELLER)).url).toBe('https://public.example/p');
  });

  it('is for the owning seller and paid invoices only', async () => {
    await expect(createPayerProofLink(paidInvoice, 'GOTHER')).rejects.toThrow();
    await expect(createPayerProofLink({ ...paidInvoice, status: 'PENDING' }, SELLER)).rejects.toThrow();
    expect(invoiceApi.createProofLink).not.toHaveBeenCalled();
  });
});

describe('proofDownloadErrorMessage', () => {
  it('explains the API status', () => {
    expect(proofDownloadErrorMessage({ response: { status: 503 } })).toMatch(/Try again/);
    expect(proofDownloadErrorMessage({ response: { status: 410 } })).toMatch(/expired/);
    expect(proofDownloadErrorMessage({ response: { status: 409 } })).toMatch(/no on-chain payment/);
    expect(proofDownloadErrorMessage(new Error('network'))).toBe('Could not download the payment proof.');
  });
});

describe('proofPdfCustomerEmail (Issue #1146)', () => {
  it('returns a usable email and drops blank or literal null values', () => {
    expect(proofPdfCustomerEmail(' client@example.com ')).toBe('client@example.com');
    expect(proofPdfCustomerEmail('')).toBe('');
    expect(proofPdfCustomerEmail('null')).toBe('');
    expect(proofPdfCustomerEmail('undefined')).toBe('');
    expect(proofPdfCustomerEmail(null)).toBe('');
  });
});
