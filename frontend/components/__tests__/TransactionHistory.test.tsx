// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const WALLET_PK = 'GABC123DEF456';
const OTHER_PK = 'GOTHERPARTYKEY1234567890123456789012345678901234567890';
const HASH = 'a'.repeat(64);

const mockState = vi.hoisted(() => ({
  pages: [] as any[][],
  callCount: 0,
  streamHandler: null as null | ((record: any) => void),
  lookup: vi.fn(async () => ({ success: true, data: {} as Record<string, any> })),
}));

vi.mock('@/lib/stellar', () => ({
  get server() {
    return {
      payments: () => {
        const builder: any = {
          forAccount: () => builder,
          order: () => builder,
          limit: () => builder,
          join: () => builder,
          cursor: (value: string) => {
            builder._cursor = value;
            return builder;
          },
          stream: ({ onmessage }: any) => {
            mockState.streamHandler = onmessage;
            return () => undefined;
          },
          call: async () => {
            const index = mockState.callCount;
            mockState.callCount += 1;
            return { records: mockState.pages[index] ?? [] };
          },
        };
        return builder;
      },
      transactions: () => {
        throw new Error('per-row transaction fetch must not happen');
      },
    };
  },
}));

vi.mock('@/lib/api', () => ({
  invoiceApi: { lookupInvoices: mockState.lookup },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/networkBadgeModel', () => ({
  networkBadgeModel: vi.fn().mockReturnValue('TESTNET'),
}));

import TransactionHistory from '../TransactionHistory';
import { clearTransactionHistoryCache } from '@/lib/useTransactionHistory';

function record(overrides: any = {}) {
  return {
    id: 'op-1',
    paging_token: 'tok-1',
    transaction_hash: HASH,
    type: 'payment',
    from: OTHER_PK,
    to: WALLET_PK,
    amount: '100.0000000',
    asset_type: 'native',
    created_at: '2026-01-15T10:30:00.000Z',
    transaction_attr: { memo: 'INV-9', ledger: 424242, created_at: '2026-01-15T10:30:00.000Z' },
    ...overrides,
  };
}

beforeEach(() => {
  mockState.pages = [];
  mockState.callCount = 0;
  mockState.streamHandler = null;
  mockState.lookup.mockClear();
  mockState.lookup.mockResolvedValue({ success: true, data: {} });
  clearTransactionHistoryCache();
});

describe('TransactionHistory', () => {
  it('shows friendly empty-state copy when transactions are empty', async () => {
    mockState.pages = [[]];
    render(<TransactionHistory publicKey={WALLET_PK} />);
    await waitFor(() => expect(screen.getByText('No transactions yet')).toBeInTheDocument());
    expect(mockState.callCount).toBe(1);
  });

  it('one request per page, embedded memo/ledger, invoice link', async () => {
    mockState.pages = [[record()]];
    mockState.lookup.mockResolvedValue({
      success: true,
      data: { [HASH]: { invoiceId: 'inv-9', invoiceNumber: 'INV-9' } },
    });
    render(<TransactionHistory publicKey={WALLET_PK} />);
    await waitFor(() => expect(screen.getByText('Received from')).toBeInTheDocument());
    expect(screen.getByText('INV-9', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText(/Ledger 424242/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /invoice inv-9/i })).toHaveAttribute('href', '/invoice/inv-9');
    expect(mockState.callCount).toBe(1);
    expect(mockState.lookup).toHaveBeenCalledWith(WALLET_PK, [HASH]);
  });

  it('Load more fetches the next cursor page; live stream prepends', async () => {
    const first = Array.from({ length: 20 }, (_, i) =>
      record({ id: `op-${i}`, paging_token: `tok-${i}`, transaction_hash: String(i).padStart(64, '0') }));
    mockState.pages = [first, [record({ id: 'op-old', paging_token: 'tok-old', from: WALLET_PK, to: OTHER_PK })]];
    render(<TransactionHistory publicKey={WALLET_PK} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /load more/i })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /load more/i }));
    await waitFor(() => expect(screen.getByText('Sent to')).toBeInTheDocument());
    expect(mockState.callCount).toBe(2);
    // Live arrival prepends without another page request.
    await waitFor(() => expect(mockState.streamHandler).not.toBeNull());
    act(() => { mockState.streamHandler?.(record({ id: 'op-live', paging_token: 'tok-live', amount: '5.0000000' })); });
    await waitFor(() => expect(screen.getAllByText('Received from').length).toBeGreaterThan(20));
    expect(mockState.callCount).toBe(2);
  }, 20_000);

  it('sent / received filters cover loaded rows', async () => {
    mockState.pages = [[
      record(),
      record({ id: 'op-2', paging_token: 'tok-2', from: WALLET_PK, to: OTHER_PK }),
    ]];
    render(<TransactionHistory publicKey={WALLET_PK} />);
    await waitFor(() => expect(screen.getByText('Received from')).toBeInTheDocument());
    expect(screen.getByText('Sent to')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Received' }));
    expect(screen.queryByText('Sent to')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sent' }));
    expect(screen.getByText('Sent to')).toBeInTheDocument();
    expect(screen.queryByText('Received from')).not.toBeInTheDocument();
  });
});
