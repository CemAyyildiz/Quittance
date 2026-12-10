import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import DashboardPage from '../dashboard/page';
import { importInvoiceBackup, invoiceApi } from '@/lib/api';
import { useWalletStore } from '@/lib/store';
import { toast } from 'sonner';

const CONNECTED_WALLET = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const OTHER_WALLET = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

vi.mock('@/lib/api', () => ({
  importInvoiceBackup: vi.fn(),
  invoiceApi: {
    getAll: vi.fn(),
    getStats: vi.fn(),
  },
}));

vi.mock('@/lib/store', () => ({
  useWalletStore: vi.fn(),
}));

vi.mock('@/lib/export', () => ({
  downloadAllInvoicesCSV: vi.fn(),
  downloadPaidInvoiceCSV: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/components/InvoiceCard', () => ({ default: () => null }));
vi.mock('@/components/WalletConnect', () => ({ default: () => null }));
vi.mock('@/components/UserProfile', () => ({ default: () => null }));
vi.mock('@/components/TransactionHistory', () => ({ default: () => null }));
vi.mock('@/components/NetworkBadge', () => ({ default: () => null }));
vi.mock('@/components/InvoiceBackupExport', () => ({ default: () => null }));

function makeJsonFile(content: string, name = 'backup.json') {
  const file = new File([content], name, { type: 'application/json' });
  Object.defineProperty(file, 'text', {
    value: async () => content,
  });
  return file;
}

afterEach(() => {
  cleanup();
});

describe('Dashboard JSON backup import (#1174, #1175)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useWalletStore).mockReturnValue({
      connected: true,
      publicKey: CONNECTED_WALLET,
    } as never);
    vi.mocked(invoiceApi.getAll).mockResolvedValue({ data: [], pagination: {} } as never);
    vi.mocked(invoiceApi.getStats).mockResolvedValue({ data: [{}] } as never);
  });

  it('handles an empty backup file without crashing or reporting an error (#1175)', async () => {
    render(<DashboardPage />);
    const input = await screen.findByLabelText('Import invoice JSON backup');

    fireEvent.change(input, {
      target: { files: [makeJsonFile('   ')] },
    });

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('Imported 0 invoices; skipped 0');
    });
    expect(toast.error).not.toHaveBeenCalled();
    expect(importInvoiceBackup).not.toHaveBeenCalled();
  });

  it('sends the Freighter wallet address and backup rows verbatim without rewriting sellerPublicKey (#1175, #1174)', async () => {
    const fixture = [
      { id: 'own-1', sellerPublicKey: CONNECTED_WALLET, status: 'PENDING' },
      { id: 'foreign-1', sellerPublicKey: OTHER_WALLET, status: 'PENDING' },
      { id: 'paid-1', sellerPublicKey: CONNECTED_WALLET, status: 'PENDING' },
    ];
    vi.mocked(importInvoiceBackup).mockResolvedValue({
      success: true,
      data: {
        imported: 1,
        skipped: 1,
        skippedIds: ['paid-1'],
        rejected: 1,
        rejectedIds: ['foreign-1'],
      },
    });

    render(<DashboardPage />);
    const input = await screen.findByLabelText('Import invoice JSON backup');

    fireEvent.change(input, {
      target: { files: [makeJsonFile(JSON.stringify(fixture))] },
    });

    await waitFor(() => {
      expect(importInvoiceBackup).toHaveBeenCalledWith(CONNECTED_WALLET, fixture);
    });
    expect(toast.success).toHaveBeenCalledWith(
      'Imported 1 invoice; skipped 1; rejected 1 from another wallet',
    );
  });
});
