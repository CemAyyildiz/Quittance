import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

// Mock API mode runs through the same hooks: the invoiceApi under test
// IS the mock implementation, spied on per-test where control is needed.
vi.mock('@/lib/api', async () => {
  const { mockInvoiceApi } = await import('../mock-api');
  return { invoiceApi: mockInvoiceApi };
});

vi.mock('@/lib/stellar', () => ({
  checkWalletConnection: vi.fn().mockResolvedValue(true),
  isWalletAllowed: vi.fn().mockResolvedValue(true),
  getUserPublicKey: vi.fn().mockResolvedValue(null),
  getWalletNetwork: vi.fn().mockResolvedValue('TESTNET'),
  getConfiguredNetwork: () => 'TESTNET',
  getNetworkMismatch: () => false,
  getAccountBalance: vi.fn().mockResolvedValue([]),
  requestWalletAccess: vi.fn().mockResolvedValue(true),
}));

import { invoiceApi } from '@/lib/api';
import { useWalletStore } from '@/lib/store';
import { QueryClient, QueryProvider } from '../queries/client';
import { invoiceKeys } from '../queries/keys';
import {
  applyInvoiceRealtimeEvent,
  useAnchorInvoice,
  useDuplicateInvoice,
  useExtendExpiry,
  useInvoice,
  useInvoiceHistory,
  useInvoiceList,
  useInvoiceStats,
  useMarkUncollectible,
  usePaymentInfo,
  useRefundInvoice,
  useVoidInvoice,
} from '../queries/invoice-queries';
import type { Invoice } from '../queries/types';

const SELLER = 'GSELLERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER = 'GOTHERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: 'inv_1',
    network: 'TESTNET',
    invoiceKey: 'a'.repeat(64),
    sellerPublicKey: SELLER,
    amount: 12.5,
    assetCode: 'XLM',
    memo: 'INV-1',
    status: 'PENDING',
    createdAt: '2026-12-20T00:00:00.000Z',
    expiresAt: '2026-12-27T00:00:00.000Z',
    originalExpiresAt: '2026-12-27T00:00:00.000Z',
    expiryExtended: false,
    payments: [],
    receivedAmount: '0',
    remainingAmount: '12.5',
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (_value: T) => void;
  let reject!: (_error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function wrapperFor(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryProvider client={client}>{children}</QueryProvider>;
  };
}

const envelope = <T,>(data: T) => ({ success: true, data });

beforeEach(() => {
  vi.restoreAllMocks();
  useWalletStore.setState({ publicKey: null, balance: '0', connected: false });
});

describe('query cache core', () => {
  it('deduplicates concurrent requests for the same key', async () => {
    const client = new QueryClient();
    const request = deferred<ReturnType<typeof envelope<Invoice>>>();
    const getById = vi.spyOn(invoiceApi, 'getById').mockReturnValue(request.promise as never);

    const { result } = renderHook(
      () => ({
        first: useInvoice('inv_1', SELLER, { sellerPublicKey: SELLER }),
        second: useInvoice('inv_1', SELLER, { sellerPublicKey: SELLER }),
      }),
      { wrapper: wrapperFor(client) },
    );

    expect(getById).toHaveBeenCalledTimes(1);
    expect(result.current.first.isLoading).toBe(true);

    await act(async () => {
      request.resolve(envelope(makeInvoice()));
    });
    expect(result.current.first.data?.id).toBe('inv_1');
    expect(result.current.second.data?.id).toBe('inv_1');
    expect(getById).toHaveBeenCalledTimes(1);
  });

  it('cancels a superseded request and drops its late response', async () => {
    const client = new QueryClient();
    const first = deferred<string>();
    let firstSignal: AbortSignal | undefined;
    const firstPromise = client.fetchQuery(['invoice', SELLER, 'inv_1'], (signal) => {
      firstSignal = signal;
      return first.promise;
    });

    const second = await client.fetchQuery(['invoice', SELLER, 'inv_1'], async () => 'newer', {
      force: true,
      supersede: true,
    });

    expect(second).toBe('newer');
    expect(firstSignal?.aborted).toBe(true);
    await expect(firstPromise).rejects.toMatchObject({ name: 'AbortError' });

    // A fetcher that ignores the signal still cannot overwrite the cache.
    first.resolve('stale');
    await act(async () => undefined);
    expect(client.getQueryData(['invoice', SELLER, 'inv_1'])).toBe('newer');
  });

  it('cancels the previous filter request when the filter changes mid-flight', async () => {
    const client = new QueryClient();
    const pending = deferred<unknown>();
    let pendingSignal: AbortSignal | undefined;
    vi.spyOn(invoiceApi, 'getAll').mockImplementation(((
      params: { status?: string },
      options?: { signal?: AbortSignal },
    ) => {
      if (params.status === 'PENDING') {
        pendingSignal = options?.signal;
        return pending.promise;
      }
      return Promise.resolve({
        success: true,
        data: [makeInvoice({ id: 'inv_paid', status: 'PAID' })],
        pagination: {},
      });
    }) as never);

    const { result, rerender } = renderHook(
      ({ status }: { status: string }) => useInvoiceList(SELLER, { status, limit: 50 }),
      {
        wrapper: wrapperFor(client),
        initialProps: { status: 'PENDING' },
      },
    );
    expect(result.current.isLoading).toBe(true);

    rerender({ status: 'PAID' });
    expect(pendingSignal?.aborted).toBe(true);
    await waitFor(() => expect(result.current.data?.invoices[0]?.id).toBe('inv_paid'));

    // The slow previous-filter response lands late and is dropped.
    await act(async () => {
      pending.resolve({
        success: true,
        data: [makeInvoice({ id: 'inv_pending' })],
        pagination: {},
      });
    });
    expect(result.current.data?.invoices[0]?.id).toBe('inv_paid');
  });

  it('renders stale cache instantly and revalidates in the background', async () => {
    const client = new QueryClient();
    const getById = vi
      .spyOn(invoiceApi, 'getById')
      .mockResolvedValueOnce(envelope(makeInvoice({ amount: 1 })) as never)
      .mockResolvedValueOnce(envelope(makeInvoice({ amount: 2 })) as never);

    const first = renderHook(() => useInvoice('inv_1', SELLER, { staleTime: 0 }), {
      wrapper: wrapperFor(client),
    });
    await waitFor(() => expect(first.result.current.data?.amount).toBe(1));
    first.unmount();

    const second = renderHook(() => useInvoice('inv_1', SELLER, { staleTime: 0 }), {
      wrapper: wrapperFor(client),
    });
    // Instant cached render, then the revalidation lands.
    expect(second.result.current.data?.amount).toBe(1);
    expect(second.result.current.isLoading).toBe(false);
    await waitFor(() => expect(second.result.current.data?.amount).toBe(2));
    expect(getById).toHaveBeenCalledTimes(2);
  });

  it('retries network failures with backoff but never retries a 404', async () => {
    const client = new QueryClient();
    const retryDelay = vi.fn(() => 1);
    let attempts = 0;
    const data = await client.fetchQuery(
      ['flaky'],
      async () => {
        attempts += 1;
        if (attempts < 3) throw new Error('Network Error');
        return 'ok';
      },
      { retry: 2, retryDelay },
    );
    expect(data).toBe('ok');
    expect(attempts).toBe(3);
    expect(retryDelay.mock.calls).toEqual([[0], [1]]);

    const notFound = { response: { status: 404 } };
    const fetcher = vi.fn(async () => {
      throw notFound;
    });
    await expect(client.fetchQuery(['missing'], fetcher, { retry: 2, retryDelay })).rejects.toBe(
      notFound,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);

    // The not-found result is cached briefly…
    await expect(client.fetchQuery(['missing'], fetcher)).rejects.toBe(notFound);
    expect(fetcher).toHaveBeenCalledTimes(1);
    // …but a forced refetch (the pay page Retry button) tries again.
    await expect(client.fetchQuery(['missing'], fetcher, { force: true })).rejects.toBe(notFound);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('keys list pages by cursor/filter and reuses cached pages', async () => {
    const client = new QueryClient();
    const getAll = vi.spyOn(invoiceApi, 'getAll').mockImplementation((async (params: {
      cursor?: string;
    }) => ({
      success: true,
      data: [makeInvoice({ id: params.cursor ? 'inv_page2' : 'inv_page1' })],
      pagination: { nextCursor: params.cursor ? undefined : 'cursor-2' },
    })) as never);

    const { result, rerender } = renderHook(
      ({ cursor }: { cursor?: string }) =>
        useInvoiceList(SELLER, { limit: 50, cursor }, { staleTime: 0 }),
      { wrapper: wrapperFor(client), initialProps: {} as { cursor?: string } },
    );
    await waitFor(() => expect(result.current.data?.invoices[0]?.id).toBe('inv_page1'));
    expect(result.current.data?.nextCursor).toBe('cursor-2');

    rerender({ cursor: 'cursor-2' });
    await waitFor(() => expect(result.current.data?.invoices[0]?.id).toBe('inv_page2'));

    rerender({});
    // Back to page 1: instant from cache while it revalidates.
    expect(result.current.data?.invoices[0]?.id).toBe('inv_page1');
    await waitFor(() => expect(getAll).toHaveBeenCalledTimes(3));
  });
});

describe('account scoping', () => {
  it('clears the cache on account switch via the #1264 clearer', () => {
    const client = new QueryClient();
    const dispose = client.registerAccountClearer();
    useWalletStore.getState().setWallet(SELLER, '1');
    client.setQueryData(
      invoiceKeys.detail(SELLER, 'inv_1'),
      makeInvoice({ customerEmail: 'client@example.com' }),
    );
    expect(client.getQueryData<Invoice>(invoiceKeys.detail(SELLER, 'inv_1'))?.customerEmail).toBe(
      'client@example.com',
    );

    useWalletStore.getState().setWallet(OTHER, '1');
    expect(client.getQueryData(invoiceKeys.detail(SELLER, 'inv_1'))).toBeUndefined();
    dispose();
  });

  it('never shows seller-private fields after switching to a non-owner', async () => {
    const client = new QueryClient();
    vi.spyOn(invoiceApi, 'getById').mockImplementation((async (
      _id: string,
      sellerPublicKey?: string,
    ) =>
      envelope(
        makeInvoice(sellerPublicKey === SELLER ? { customerEmail: 'client@example.com' } : {}),
      )) as never);

    const { result, rerender } = renderHook(
      ({ viewer }: { viewer: string }) => useInvoice('inv_1', viewer, { sellerPublicKey: viewer }),
      { wrapper: wrapperFor(client), initialProps: { viewer: SELLER } },
    );
    await waitFor(() => expect(result.current.data?.customerEmail).toBe('client@example.com'));

    rerender({ viewer: OTHER });
    // Different scope key: the seller-scoped entry is not served at all.
    expect(result.current.data?.customerEmail).toBeUndefined();
    await waitFor(() => expect(result.current.data?.id).toBe('inv_1'));
    expect(result.current.data?.customerEmail).toBeUndefined();
  });
});

/** Mount every read hook for inv_1 and settle, then reset call counts. */
async function mountReads(client: QueryClient) {
  const invoice = makeInvoice();
  const spies = {
    getById: vi.spyOn(invoiceApi, 'getById').mockResolvedValue(envelope(invoice) as never),
    getAll: vi.spyOn(invoiceApi, 'getAll').mockResolvedValue({
      success: true,
      data: [invoice],
      pagination: {},
    } as never),
    getStats: vi.spyOn(invoiceApi, 'getStats').mockResolvedValue(
      envelope([
        {
          total_invoices: 1,
          paid_invoices: 0,
          pending_invoices: 1,
          expired_invoices: 0,
          total_revenue: 0,
        },
      ]) as never,
    ),
    getHistory: vi.spyOn(invoiceApi, 'getHistory').mockResolvedValue(envelope([]) as never),
    getPaymentInfo: vi
      .spyOn(invoiceApi, 'getPaymentInfo')
      .mockResolvedValue(envelope({ paymentUrl: 'https://example.test/pay/inv_1' }) as never),
  };

  const rendered = renderHook(
    () => ({
      detail: useInvoice('inv_1', SELLER, { sellerPublicKey: SELLER }),
      otherDetail: useInvoice('inv_1', OTHER, { sellerPublicKey: OTHER }),
      list: useInvoiceList(SELLER, { limit: 50 }),
      stats: useInvoiceStats(SELLER),
      history: useInvoiceHistory('inv_1', SELLER),
      paymentInfo: usePaymentInfo('inv_1', SELLER),
      voidInvoice: useVoidInvoice(),
      duplicateInvoice: useDuplicateInvoice(),
      extendExpiry: useExtendExpiry(),
      markUncollectible: useMarkUncollectible(),
      refundInvoice: useRefundInvoice(),
      anchorInvoice: useAnchorInvoice(),
    }),
    { wrapper: wrapperFor(client) },
  );
  await waitFor(() => expect(rendered.result.current.detail.data?.id).toBe('inv_1'));
  await waitFor(() => expect(rendered.result.current.list.data?.invoices).toHaveLength(1));
  for (const spy of Object.values(spies)) spy.mockClear();
  return { ...rendered, spies };
}

describe('mutation invalidation', () => {
  it('void invalidates list/stats/history/other-scope detail, not payment info', async () => {
    const client = new QueryClient();
    const { result, spies } = await mountReads(client);
    vi.spyOn(invoiceApi, 'cancel').mockResolvedValue(
      envelope(makeInvoice({ status: 'CANCELLED' })) as never,
    );

    await act(async () => {
      await result.current.voidInvoice.mutateAsync({
        id: 'inv_1',
        sellerPublicKey: SELLER,
      });
    });

    expect(result.current.detail.data?.status).toBe('CANCELLED');
    expect(spies.getAll).toHaveBeenCalledTimes(1);
    expect(spies.getStats).toHaveBeenCalledTimes(1);
    expect(spies.getHistory).toHaveBeenCalledTimes(1);
    expect(spies.getPaymentInfo).not.toHaveBeenCalled();
    // Only the other-scope detail refetched; the seller detail was set
    // from the mutation response.
    expect(spies.getById).toHaveBeenCalledTimes(1);
    expect(spies.getById.mock.calls[0]?.[1]).toBe(OTHER);
  });

  it('mark-uncollectible invalidates list/stats/history/other-scope detail', async () => {
    const client = new QueryClient();
    const { result, spies } = await mountReads(client);
    vi.spyOn(invoiceApi, 'markUncollectible').mockResolvedValue(
      envelope(makeInvoice({ status: 'UNCOLLECTIBLE' })) as never,
    );

    await act(async () => {
      await result.current.markUncollectible.mutateAsync({
        id: 'inv_1',
        sellerPublicKey: SELLER,
      });
    });

    expect(result.current.detail.data?.status).toBe('UNCOLLECTIBLE');
    expect(spies.getAll).toHaveBeenCalledTimes(1);
    expect(spies.getStats).toHaveBeenCalledTimes(1);
    expect(spies.getHistory).toHaveBeenCalledTimes(1);
    expect(spies.getPaymentInfo).not.toHaveBeenCalled();
    expect(spies.getById).toHaveBeenCalledTimes(1);
  });

  it('duplicate invalidates list/stats only and seeds the new detail', async () => {
    const client = new QueryClient();
    const { result, spies } = await mountReads(client);
    vi.spyOn(invoiceApi, 'duplicate').mockResolvedValue(
      envelope({ invoice: makeInvoice({ id: 'inv_2' }) }) as never,
    );

    await act(async () => {
      await result.current.duplicateInvoice.mutateAsync({
        id: 'inv_1',
        sellerPublicKey: SELLER,
      });
    });

    expect(spies.getAll).toHaveBeenCalledTimes(1);
    expect(spies.getStats).toHaveBeenCalledTimes(1);
    expect(spies.getHistory).not.toHaveBeenCalled();
    expect(spies.getPaymentInfo).not.toHaveBeenCalled();
    expect(spies.getById).not.toHaveBeenCalled();
    expect(client.getQueryData<Invoice>(invoiceKeys.detail(SELLER, 'inv_2'))?.id).toBe('inv_2');
  });

  it('extend-expiry invalidates list/history/other-scope detail, not stats', async () => {
    const client = new QueryClient();
    const { result, spies } = await mountReads(client);
    vi.spyOn(invoiceApi, 'extendExpiry').mockResolvedValue(
      envelope(makeInvoice({ expiresAt: '2027-01-27T00:00:00.000Z' })) as never,
    );

    await act(async () => {
      await result.current.extendExpiry.mutateAsync({
        id: 'inv_1',
        sellerPublicKey: SELLER,
        expiresAt: '2027-01-27T00:00:00.000Z',
      });
    });

    expect(result.current.detail.data?.expiresAt).toBe('2027-01-27T00:00:00.000Z');
    expect(spies.getAll).toHaveBeenCalledTimes(1);
    expect(spies.getHistory).toHaveBeenCalledTimes(1);
    expect(spies.getStats).not.toHaveBeenCalled();
    expect(spies.getPaymentInfo).not.toHaveBeenCalled();
    expect(spies.getById).toHaveBeenCalledTimes(1);
  });

  it('refund invalidates list/stats/history/payment-info/other-scope detail', async () => {
    const client = new QueryClient();
    const { result, spies } = await mountReads(client);
    vi.spyOn(invoiceApi, 'refund').mockResolvedValue(
      envelope(makeInvoice({ status: 'REFUNDED' })) as never,
    );

    await act(async () => {
      await result.current.refundInvoice.mutateAsync({
        id: 'inv_1',
        sellerPublicKey: SELLER,
        refundTxHash: 'a'.repeat(64),
      });
    });

    expect(result.current.detail.data?.status).toBe('REFUNDED');
    expect(spies.getAll).toHaveBeenCalledTimes(1);
    expect(spies.getStats).toHaveBeenCalledTimes(1);
    expect(spies.getHistory).toHaveBeenCalledTimes(1);
    expect(spies.getPaymentInfo).toHaveBeenCalledTimes(1);
    expect(spies.getById).toHaveBeenCalledTimes(1);
  });

  it('anchor updates only the detail (plus other-scope detail revalidation)', async () => {
    const client = new QueryClient();
    const { result, spies } = await mountReads(client);
    vi.spyOn(invoiceApi, 'anchorProof').mockResolvedValue(
      envelope(makeInvoice({ status: 'PAID', anchoringTxHash: 'b'.repeat(64) })) as never,
    );

    await act(async () => {
      await result.current.anchorInvoice.mutateAsync({
        id: 'inv_1',
        sellerPublicKey: SELLER,
        digest: 'c'.repeat(64),
        txHash: 'b'.repeat(64),
      });
    });

    expect(result.current.detail.data?.anchoringTxHash).toBe('b'.repeat(64));
    expect(spies.getAll).not.toHaveBeenCalled();
    expect(spies.getStats).not.toHaveBeenCalled();
    expect(spies.getHistory).not.toHaveBeenCalled();
    expect(spies.getPaymentInfo).not.toHaveBeenCalled();
    expect(spies.getById).toHaveBeenCalledTimes(1);
  });
});

describe('optimistic updates', () => {
  it('void updates detail+list optimistically and rolls back on conflict', async () => {
    const client = new QueryClient();
    const { result, spies } = await mountReads(client);

    const cancelRequest = deferred<unknown>();
    vi.spyOn(invoiceApi, 'cancel').mockReturnValue(cancelRequest.promise as never);
    // After the rollback the resync refetch is held open so the rolled
    // back state is observable before the server truth (PAID) lands.
    const resync = deferred<unknown>();
    spies.getById.mockReturnValue(resync.promise as never);
    spies.getAll.mockReturnValue(
      Promise.resolve({
        success: true,
        data: [makeInvoice({ status: 'PAID' })],
        pagination: {},
      }) as never,
    );

    let mutation!: Promise<Invoice>;
    act(() => {
      mutation = result.current.voidInvoice.mutateAsync({
        id: 'inv_1',
        sellerPublicKey: SELLER,
      });
      mutation.catch(() => undefined);
    });

    // Optimistic: detail and dashboard list already show CANCELLED.
    expect(result.current.detail.data?.status).toBe('CANCELLED');
    expect(result.current.list.data?.invoices[0]?.status).toBe('CANCELLED');

    // The server rejects: the invoice was just paid.
    await act(async () => {
      cancelRequest.reject({
        response: { status: 409, data: { error: 'Invoice already paid' } },
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.detail.data?.status).toBe('PENDING'));

    // Resync lands with the server's truth.
    await act(async () => {
      resync.resolve(envelope(makeInvoice({ status: 'PAID' })));
      await expect(mutation).rejects.toMatchObject({
        response: { status: 409 },
      });
    });
    await waitFor(() => expect(result.current.detail.data?.status).toBe('PAID'));
    expect(result.current.list.data?.invoices[0]?.status).toBe('PAID');
  });

  it('mark-uncollectible rolls back when the server rejects it', async () => {
    const client = new QueryClient();
    const { result } = await mountReads(client);
    const request = deferred<unknown>();
    vi.spyOn(invoiceApi, 'markUncollectible').mockReturnValue(request.promise as never);

    let mutation!: Promise<Invoice>;
    act(() => {
      mutation = result.current.markUncollectible.mutateAsync({
        id: 'inv_1',
        sellerPublicKey: SELLER,
      });
      mutation.catch(() => undefined);
    });
    expect(result.current.detail.data?.status).toBe('UNCOLLECTIBLE');
    expect(result.current.list.data?.invoices[0]?.status).toBe('UNCOLLECTIBLE');

    await act(async () => {
      request.reject(new Error('Only a pending invoice can be marked'));
      await expect(mutation).rejects.toThrow('Only a pending invoice');
    });
    // Rolled back (and resynced to the same PENDING server state).
    expect(result.current.detail.data?.status).toBe('PENDING');
    expect(result.current.list.data?.invoices[0]?.status).toBe('PENDING');
  });
});

describe('realtime events', () => {
  it('updates detail/list in place and invalidates stats/payment-info', async () => {
    const client = new QueryClient();
    const { result, spies } = await mountReads(client);

    act(() => {
      applyInvoiceRealtimeEvent(client, {
        type: 'invoice.updated',
        invoice: makeInvoice({ status: 'PAID' }),
      });
    });

    expect(result.current.detail.data?.status).toBe('PAID');
    expect(result.current.list.data?.invoices[0]?.status).toBe('PAID');
    expect(spies.getById).not.toHaveBeenCalled();
    expect(spies.getAll).not.toHaveBeenCalled();
    await waitFor(() => expect(spies.getStats).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(spies.getPaymentInfo).toHaveBeenCalledTimes(1));
  });
});

describe('mock API mode', () => {
  it('reads and mutates through the same hooks with the mock API', async () => {
    const client = new QueryClient();
    const mockSeller = 'GABC123EXAMPLE456';
    const { result } = renderHook(
      () => ({
        detail: useInvoice('2', mockSeller, {
          sellerPublicKey: mockSeller,
        }),
        list: useInvoiceList(mockSeller, { limit: 50 }),
        stats: useInvoiceStats(mockSeller),
        history: useInvoiceHistory('2', mockSeller),
        paymentInfo: usePaymentInfo('2', mockSeller),
        duplicateInvoice: useDuplicateInvoice(),
      }),
      { wrapper: wrapperFor(client) },
    );

    await waitFor(() => expect(result.current.detail.data?.id).toBe('2'), { timeout: 3000 });
    await waitFor(
      () => expect(result.current.list.data?.invoices.map((invoice) => invoice.id)).toContain('2'),
      { timeout: 3000 },
    );
    await waitFor(() => expect(result.current.stats.data?.total_invoices).toBeGreaterThan(0), {
      timeout: 3000,
    });
    await waitFor(() => expect(result.current.history.data?.[0]?.status).toBe('CREATED'), {
      timeout: 3000,
    });
    await waitFor(() => expect(result.current.paymentInfo.data?.paymentUrl).toContain('/pay/2'), {
      timeout: 3000,
    });

    let duplicatedId = '';
    await act(async () => {
      const duplicated = await result.current.duplicateInvoice.mutateAsync({
        id: '2',
        sellerPublicKey: mockSeller,
      });
      duplicatedId = duplicated.invoice.id;
    });
    expect(duplicatedId).not.toBe('');
    expect(client.getQueryData<Invoice>(invoiceKeys.detail(mockSeller, duplicatedId))?.id).toBe(
      duplicatedId,
    );
  });
});
