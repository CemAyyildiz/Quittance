/**
 * Tests for invoice PDF export (issue #989)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openInvoicePDF, generateInvoicePDF } from '../export';

// Mock html2pdf.js
const mockSave = vi.fn();
const mockFrom = vi.fn(() => ({ save: mockSave }));
const mockSet = vi.fn(() => ({ from: mockFrom }));
const mockHtml2pdf = vi.fn(() => ({ set: mockSet }));

vi.mock('html2pdf.js', () => ({
  default: mockHtml2pdf,
}));

describe('Invoice PDF Export (Issue #989)', () => {
  const paidInvoice = {
    id: 'test-invoice-123',
    network: 'TESTNET',
    amount: 100.50,
    assetCode: 'XLM',
    memo: 'TEST-MEMO-001',
    status: 'PAID',
    paymentTxHash: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
    sellerPublicKey: 'GTEST1XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    payerPublicKey: 'GPAYER1XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    customerName: 'Test Customer',
    customerEmail: 'customer@example.com',
    description: 'Test payment',
    createdAt: '2024-01-01T00:00:00Z',
    expiresAt: '2024-01-08T00:00:00Z',
    paidAt: '2024-01-02T12:00:00Z',
  };

  const paidInvoiceWithIssuer = {
    ...paidInvoice,
    assetCode: 'USDC',
    assetIssuer: 'GISSUER1XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  };

  const unpaidInvoice = {
    ...paidInvoice,
    status: 'PENDING',
    paymentTxHash: undefined,
    payerPublicKey: undefined,
    paidAt: undefined,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    
    // Mock document methods
    document.createElement = vi.fn((tagName: string) => {
      const element = {
        innerHTML: '',
        style: {},
        remove: vi.fn(),
      };
      return element as any;
    });

    document.body.appendChild = vi.fn();
    document.body.removeChild = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses the invoice verification network for the label and explorer link', () => {
    vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'PUBLIC');
    const testnetPdf = generateInvoicePDF(paidInvoice);
    expect(testnetPdf).toContain(
      '<tr><td>Network</td><td style="font-size: 11px;">TESTNET</td></tr>',
    );
    expect(testnetPdf).toContain('/explorer/testnet/tx/');
    expect(testnetPdf).not.toContain('/explorer/public/tx/');

    vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'TESTNET');
    const publicPdf = generateInvoicePDF({ ...paidInvoice, network: 'PUBLIC' });
    expect(publicPdf).toContain(
      '<tr><td>Network</td><td style="font-size: 11px;">PUBLIC</td></tr>',
    );
    expect(publicPdf).toContain('/explorer/public/tx/');
    expect(publicPdf).not.toContain('/explorer/testnet/tx/');
  });

  it('does not guess a network from the hash when the invoice omits it', () => {
    vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'PUBLIC');
    const { network: _network, ...invoiceWithoutNetwork } = paidInvoice;
    const pdf = generateInvoicePDF(invoiceWithoutNetwork);

    expect(pdf).toContain('<tr><td>Network</td><td style="font-size: 11px;">Unknown</td></tr>');
    expect(pdf).not.toContain('/explorer/testnet/tx/');
    expect(pdf).not.toContain('/explorer/public/tx/');
  });

  it('should only allow PDF generation for paid invoices', async () => {
    await expect(openInvoicePDF(unpaidInvoice as any)).rejects.toThrow(
      'PDF proof is only available for paid invoices'
    );
  });

  it('should generate PDF with filename including invoice number and UTC paid date', async () => {
    await openInvoicePDF({ ...paidInvoice, invoiceNumber: 'INV-99' } as any);

    expect(mockSet).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: 'invoice-proof-INV-99-2024-01-02.pdf',
      })
    );
  });

  it('should fall back to invoice id in filename when number is missing', async () => {
    await openInvoicePDF(paidInvoice as any);

    expect(mockSet).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: `invoice-proof-${paidInvoice.id}-2024-01-02.pdf`,
      })
    );
  });

  it('should include all required fields in PDF content', () => {
    const pdfContent = generateInvoicePDF(paidInvoice as any);

    // Check that all required fields are present
    expect(pdfContent).toContain(paidInvoice.amount.toString());
    expect(pdfContent).toContain(paidInvoice.assetCode);
    expect(pdfContent).toContain(paidInvoice.memo);
    expect(pdfContent).toContain(paidInvoice.paymentTxHash);
    expect(pdfContent).toContain(paidInvoice.sellerPublicKey);
    expect(pdfContent).toContain(paidInvoice.payerPublicKey);
  });

  it('should render the optional client name escaped in the proof', () => {
    const pdfContent = generateInvoicePDF({
      ...paidInvoice,
      customerName: '<script>alert("x")</script>',
    } as any);

    expect(pdfContent).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  });

  it('should include Stellar Expert link for paid invoices', () => {
    const pdfContent = generateInvoicePDF(paidInvoice as any);

    // Should contain Stellar Expert link
    expect(pdfContent).toContain('stellar.expert');
    expect(pdfContent).toContain('blockchain-info');
    expect(pdfContent).toContain('Payment Verified');
  });

  it('should embed the verify URL link and QR code SVG in paid proof PDFs', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://quittance.example.com');
    const pdfContent = generateInvoicePDF(paidInvoice as any);

    expect(pdfContent).toContain(
      `https://quittance.example.com/verify/${paidInvoice.id}`,
    );
    expect(pdfContent).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(pdfContent).toContain('aria-label="Verification QR code"');

    const unpaidPdfContent = generateInvoicePDF(unpaidInvoice as any);
    expect(unpaidPdfContent).not.toContain(`/verify/${unpaidInvoice.id}`);
    expect(unpaidPdfContent).not.toContain('aria-label="Verification QR code"');
  });

  it('should include asset issuer when present and asset is non-native', () => {
    const pdfContent = generateInvoicePDF(paidInvoiceWithIssuer as any);

    expect(pdfContent).toContain('USDC');
    expect(pdfContent).toContain(paidInvoiceWithIssuer.assetIssuer);
    expect(pdfContent).toContain('Asset Issuer');
  });

  it('should not include asset issuer for native XLM', () => {
    const pdfContent = generateInvoicePDF(paidInvoice as any);

    expect(pdfContent).toContain('XLM');
    expect(pdfContent).not.toContain('Asset Issuer');
  });

  it('should handle missing payer name and email gracefully', () => {
    const invoiceWithoutPayerInfo = {
      ...paidInvoice,
      payerName: undefined,
      payerEmail: undefined,
    };

    const pdfContent = generateInvoicePDF(invoiceWithoutPayerInfo as any);

    // Should not render undefined
    expect(pdfContent).not.toContain('undefined');
    // Should still have payer address
    expect(pdfContent).toContain(paidInvoice.payerPublicKey);
  });

  it('should wrap long addresses within page boundaries', () => {
    const pdfContent = generateInvoicePDF(paidInvoice as any);

    // Check that word-break: break-all is applied to long addresses
    expect(pdfContent).toContain('word-break: break-all');
  });

  it('should not trigger popup (use direct download)', async () => {
    await openInvoicePDF(paidInvoice as any);

    // html2pdf's save method should be called (downloads directly)
    expect(mockSave).toHaveBeenCalled();
  });

  it('should create temporary container off-screen during PDF generation', async () => {
    await openInvoicePDF(paidInvoice as any);

    expect(document.createElement).toHaveBeenCalledWith('div');
    expect(document.body.appendChild).toHaveBeenCalled();
    expect(document.body.removeChild).toHaveBeenCalled();
  });

  it('should cleanup temporary container even if PDF generation fails', async () => {
    mockSave.mockRejectedValueOnce(new Error('PDF generation failed'));

    await expect(openInvoicePDF(paidInvoice as any)).rejects.toThrow();
    
    expect(document.body.removeChild).toHaveBeenCalled();
  });
});

describe('Proof PDF customer email opt-in (Issue #1146)', () => {
  const fixture = {
    id: 'inv-fixture-pdf-1146',
    amount: 42.5,
    assetCode: 'USDC',
    memo: 'INV-FIXTURE-1146',
    status: 'PAID',
    paymentTxHash: 'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00',
    sellerPublicKey: 'GSELLERPUBLICKEYFIXTUREAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    payerPublicKey: 'GPAYERPUBLICKEYFIXTUREAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    customerName: 'Fixture Client',
    customerEmail: 'client@example.com',
    description: 'Fixture services',
    createdAt: '2026-01-01T00:00:00Z',
    expiresAt: '2026-01-08T00:00:00Z',
    paidAt: '2026-01-15T10:30:00Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();

    document.createElement = vi.fn((tagName: string) => {
      const element = {
        innerHTML: '',
        style: {},
        remove: vi.fn(),
      };
      return element as any;
    });

    document.body.appendChild = vi.fn();
    document.body.removeChild = vi.fn();
  });

  it('omits the customer email from the default proof PDF', () => {
    const pdfContent = generateInvoicePDF(fixture as any);

    expect(pdfContent).not.toContain(fixture.customerEmail);
    expect(pdfContent).not.toContain('>Email<');
    expect(pdfContent).toContain(fixture.customerName);
    expect(pdfContent).toContain(fixture.paymentTxHash);
  });

  it('adds the customer email when the seller opts in for that download', () => {
    const pdfContent = generateInvoicePDF(fixture as any, { includeCustomerEmail: true });

    expect(pdfContent).toContain(fixture.customerEmail);
    expect(pdfContent).toContain(fixture.paymentTxHash);
  });

  it('does not print the word "null" when the opted-in email is missing', () => {
    const missingEmailPdf = generateInvoicePDF(
      { ...fixture, customerEmail: null } as any,
      { includeCustomerEmail: true },
    );
    const literalNullPdf = generateInvoicePDF(
      { ...fixture, customerEmail: 'null' } as any,
      { includeCustomerEmail: true },
    );

    expect(missingEmailPdf).not.toContain('>null<');
    expect(missingEmailPdf).not.toMatch(/Email<\/div><div class="info-value">null/);
    expect(missingEmailPdf).toContain(fixture.paymentTxHash);
    expect(literalNullPdf).not.toContain('>null<');
    expect(literalNullPdf).toContain(fixture.paymentTxHash);
  });

  it('keeps the default download email-free when openInvoicePDF is called without opt-in', async () => {
    await openInvoicePDF(fixture as any);

    const container = vi.mocked(document.createElement).mock.results[0]?.value as {
      innerHTML: string;
    };
    expect(container.innerHTML).not.toContain(fixture.customerEmail);
    expect(container.innerHTML).toContain(fixture.paymentTxHash);
  });

  it('includes the customer email in the downloaded PDF after opt-in', async () => {
    await openInvoicePDF(fixture as any, { includeCustomerEmail: true });

    const container = vi.mocked(document.createElement).mock.results[0]?.value as {
      innerHTML: string;
    };
    expect(container.innerHTML).toContain(fixture.customerEmail);
    expect(container.innerHTML).toContain(fixture.paymentTxHash);
  });
});
