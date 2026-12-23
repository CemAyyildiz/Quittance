/**
 * BatchInvoiceUpload.test.tsx (#1266): choose file → map columns →
 * preview with inline validation → fix/exclude rows → submit → download.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryProvider } from '@/lib/queries/client';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';

const createBatch = vi.fn();

vi.mock('@/lib/api', () => ({
  invoiceApi: {
    createBatch: (...args: unknown[]) => createBatch(...args),
  },
}));

vi.mock('@/lib/store', () => ({
  useWalletAddress: () => SELLER,
  registerAccountScopedClearer: () => () => undefined,
}));

const { default: BatchInvoiceUpload } = await import('../BatchInvoiceUpload');

function renderUpload() {
  const client = new QueryClient({ retry: 0 });
  return render(
    <QueryProvider client={client}>
      <BatchInvoiceUpload sellerPublicKey={SELLER} />
    </QueryProvider>,
  );
}

async function uploadCsv(text: string) {
  const input = screen.getByLabelText('Choose CSV file');
  const file = new File([text], 'invoices.csv', { type: 'text/csv' });
  fireEvent.change(input, { target: { files: [file] } });
}

describe('BatchInvoiceUpload', () => {
  beforeEach(() => {
    createBatch.mockReset();
  });

  it('maps columns, previews inline errors, excludes a row and submits', async () => {
    createBatch.mockResolvedValue({
      success: true,
      data: {
        count: 2,
        invoices: [
          {
            invoice: {
              id: 'inv-1',
              customerName: 'Alice',
              amount: 10,
              assetCode: 'XLM',
              memo: 'INV-AAA',
              status: 'PENDING',
              expiresAt: '2027-01-01T00:00:00.000Z',
              sellerPublicKey: SELLER,
              createdAt: '2026-12-22T00:00:00.000Z',
            },
            paymentUrl: 'https://quittance.example/pay/inv-1',
          },
          {
            invoice: {
              id: 'inv-2',
              customerName: 'Carol',
              amount: 2,
              assetCode: 'XLM',
              memo: 'INV-BBB',
              status: 'PENDING',
              expiresAt: '2027-01-01T00:00:00.000Z',
              sellerPublicKey: SELLER,
              createdAt: '2026-12-22T00:00:00.000Z',
            },
            paymentUrl: 'https://quittance.example/pay/inv-2',
          },
        ],
      },
    });

    renderUpload();
    // Headers the guesser does not know: mapping is manual.
    await uploadCsv(
      'Who,How much,Contact\n' +
        'Alice,10,alice@example.com\n' +
        'Bob,not-a-number,bob@example.com\n' +
        'Carol,2,carol@example.com\n',
    );

    const amountSelect = await screen.findByLabelText('Column for Amount');
    fireEvent.change(amountSelect, { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Column for Customer name'), {
      target: { value: '0' },
    });
    fireEvent.change(screen.getByLabelText('Column for Customer email'), {
      target: { value: '2' },
    });

    // Bob's amount is invalid inline and blocks submission.
    expect(await screen.findByText(/valid amount/i)).toBeTruthy();
    const submit = screen.getByRole('button', { name: /Create 3 invoices/ });
    expect((submit as HTMLButtonElement).disabled).toBe(true);

    // Exclude Bob instead of fixing him.
    fireEvent.click(screen.getByLabelText('Include row 2'));
    const submitTwo = screen.getByRole('button', { name: /Create 2 invoices/ });
    expect((submitTwo as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(submitTwo);
    await waitFor(() => expect(createBatch).toHaveBeenCalledTimes(1));
    const [seller, inputs, options] = createBatch.mock.calls[0];
    expect(seller).toBe(SELLER);
    expect(inputs).toEqual([
      {
        amount: 10,
        sellerPublicKey: SELLER,
        customerEmail: 'alice@example.com',
        customerName: 'Alice',
      },
      {
        amount: 2,
        sellerPublicKey: SELLER,
        customerEmail: 'carol@example.com',
        customerName: 'Carol',
      },
    ]);
    expect(options.idempotencyKey).toBeTruthy();

    expect(await screen.findByText(/Created 2 invoices/)).toBeTruthy();
    expect(screen.getByText('https://quittance.example/pay/inv-1')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /Download created invoices CSV/ }),
    ).toBeTruthy();
  });

  it('lets the seller fix an invalid cell in the preview', async () => {
    createBatch.mockResolvedValue({
      success: true,
      data: { count: 1, invoices: [] },
    });
    renderUpload();
    await uploadCsv('amount,customerName\nnope,Alice\n');

    const amountCell = await screen.findByLabelText('Row 1 Amount');
    expect(screen.getByText(/valid amount/i)).toBeTruthy();
    fireEvent.change(amountCell, { target: { value: '1,5' } });

    const submit = screen.getByRole('button', { name: /Create 1 invoice/ });
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(createBatch).toHaveBeenCalledTimes(1));
    expect(createBatch.mock.calls[0][1][0].amount).toBe(1.5);
  });

  it('shows server per-row errors against the preview rows', async () => {
    createBatch.mockRejectedValue({
      response: {
        data: {
          error: 'Batch contains memo collisions; no invoices were created.',
          rowErrors: [{ index: 0, fields: { memo: ['already used'] } }],
        },
      },
    });
    renderUpload();
    await uploadCsv('amount,memo\n10,TAKEN\n');

    const submit = await screen.findByRole('button', { name: /Create 1 invoice/ });
    fireEvent.click(submit);
    expect(await screen.findByText(/memo: already used/)).toBeTruthy();
  });

  it('rejects an oversize file before parsing it', async () => {
    renderUpload();
    const input = screen.getByLabelText('Choose CSV file');
    const file = new File(['amount\n1\n'], 'big.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'size', { value: 600 * 1024 });
    fireEvent.change(input, { target: { files: [file] } });
    expect(await screen.findByText(/too large/i)).toBeTruthy();
    expect(createBatch).not.toHaveBeenCalled();
  });
});
