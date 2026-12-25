import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const { getUnmatchedPayments, resolveUnmatchedPayment, applyUnmatchedPayment } = vi.hoisted(() => ({
  getUnmatchedPayments: vi.fn(), resolveUnmatchedPayment: vi.fn(), applyUnmatchedPayment: vi.fn(),
}));
vi.mock('@/lib/api', () => ({ invoiceApi: { getUnmatchedPayments, resolveUnmatchedPayment, applyUnmatchedPayment } }));
import UnmatchedPaymentsPanel from '../UnmatchedPaymentsPanel';

const entry = {
  id: '29dcc6dd-a7c0-4fb0-a515-84e6d4d3eed2', sellerPublicKey: 'seller-a', txHash: 'a'.repeat(64), ledger: 42,
  payerPublicKey: 'payer-a', assetCode: 'XLM', amount: '0.25', memo: 'INV-42', invoiceId: '22b8a30d-a0d5-4b7b-af66-1b55f5ed8127',
  reason: 'late' as const, status: 'open' as const, createdAt: new Date().toISOString(),
};

describe('UnmatchedPaymentsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUnmatchedPayments.mockImplementation((_limit: number, _offset: number, invoiceId?: string) => ({
      success: true,
      data: {
        items: invoiceId && invoiceId !== entry.invoiceId ? [] : [entry],
        total: invoiceId && invoiceId !== entry.invoiceId ? 0 : 1,
        openCount: invoiceId && invoiceId !== entry.invoiceId ? 0 : 1,
        limit: 50,
        offset: 0,
      },
    }));
    resolveUnmatchedPayment.mockResolvedValue({ success: true, data: { ...entry, status: 'dismissed' } });
    applyUnmatchedPayment.mockResolvedValue({ success: true, data: {} });
  });

  it('shows the open count badge, payment details, and late apply action', async () => {
    render(<UnmatchedPaymentsPanel />);
    expect(await screen.findByText('0.25 XLM · late')).toBeInTheDocument();
    expect(screen.getByLabelText('1 open unmatched payments')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Apply to invoice' }));
    await waitFor(() => expect(applyUnmatchedPayment).toHaveBeenCalledWith(entry.id));
  });

  it('filters the seller list to the requested invoice', async () => {
    render(<UnmatchedPaymentsPanel invoiceId="another-invoice" />);
    await waitFor(() => expect(getUnmatchedPayments).toHaveBeenCalled());
    expect(screen.queryByText('0.25 XLM · late')).not.toBeInTheDocument();
  });
});
