'use client';

/**
 * Typed invoice query/mutation hooks (#1265).
 *
 * Pages read server data only through these hooks; the mock API mode
 * works unchanged because `invoiceApi` swaps implementations behind the
 * same typed interface (`lib/api.ts`).
 *
 * Mutation invalidation is deliberately exact:
 * - void / mark-uncollectible: optimistic status on the detail and every
 *   cached seller list, rolled back on failure (then resynced, e.g. a
 *   void rejected because the invoice was just paid); on success the
 *   detail is set from the response and lists/stats/history plus
 *   other-scope detail entries are invalidated.
 * - duplicate: lists + stats (a new invoice exists); the new detail is
 *   seeded into the cache.
 * - extend-expiry: detail, lists, history (stats do not change).
 * - refund: detail, lists, stats, history, payment-info.
 * - update-description: detail, lists (stats/history do not change).
 * - anchor: detail only (status, lists and stats do not change).
 */

import { invoiceApi } from '../api';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type EntrySnapshot,
  type QueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from './client';
import {
  accountScope,
  invoiceKeys,
  isInvoiceDetailKey,
  isInvoiceHistoryKey,
  isInvoiceListKey,
  isInvoiceStatsKey,
  isPaymentInfoKey,
  type QueryKey,
} from './keys';
import type {
  DuplicateInvoiceResult,
  Invoice,
  InvoiceHistoryEntry,
  InvoiceListPage,
  InvoiceListParams,
  InvoiceStats,
  InvoiceStatus,
  PaymentInfo,
} from './types';

export interface InvoiceQueryOptions<T> {
  enabled?: boolean;
  staleTime?: number;
  refetchInterval?: number | false | ((_data: T | undefined) => number | false);
}

/**
 * One invoice. `viewerAddress` scopes the cache key; pass
 * `sellerPublicKey` when the viewer may be the owning seller so the API
 * includes private contact fields. Switching to a non-owner wallet
 * changes the scope (and clears the cache), so those fields can never
 * be shown to the next account.
 */
export function useInvoice(
  id: string,
  viewerAddress: string | null | undefined,
  options: InvoiceQueryOptions<Invoice> & {
    sellerPublicKey?: string | null;
  } = {},
): UseQueryResult<Invoice> {
  const scope = accountScope(viewerAddress);
  const sellerPublicKey = options.sellerPublicKey ?? undefined;
  return useQuery<Invoice>({
    key: invoiceKeys.detail(scope, id),
    fetcher: async (signal) => {
      const result = await invoiceApi.getById(id, sellerPublicKey, {
        signal,
      });
      return result.data;
    },
    enabled: options.enabled ?? Boolean(id),
    staleTime: options.staleTime,
    refetchInterval: options.refetchInterval,
  });
}

/** A seller's invoice list page; pagination/filters are part of the key. */
export function useInvoiceList(
  sellerAddress: string | null | undefined,
  params: InvoiceListParams,
  options: InvoiceQueryOptions<InvoiceListPage> = {},
): UseQueryResult<InvoiceListPage> {
  const scope = accountScope(sellerAddress);
  return useQuery<InvoiceListPage>({
    key: invoiceKeys.list(scope, params),
    fetcher: async (signal) => {
      const result = await invoiceApi.getAll(
        { ...params, sellerPublicKey: sellerAddress ?? undefined },
        { signal },
      );
      return {
        // Defence in depth: never cache another seller's invoices under
        // this seller's key, whatever the API returned.
        invoices: result.data.filter((invoice) => invoice?.sellerPublicKey === sellerAddress),
        nextCursor: result.pagination?.nextCursor,
        // `total` is mock-only; the real cursor pagination does not report it.
        total: (result.pagination as { total?: number } | undefined)?.total,
        limit: result.pagination?.limit,
      };
    },
    enabled: options.enabled ?? Boolean(sellerAddress),
    staleTime: options.staleTime,
    refetchInterval: options.refetchInterval,
  });
}

const EMPTY_STATS: InvoiceStats = {
  total_invoices: 0,
  paid_invoices: 0,
  pending_invoices: 0,
  expired_invoices: 0,
  total_revenue: 0,
  asset_code: 'XLM',
};

export function useInvoiceStats(
  sellerAddress: string | null | undefined,
  options: InvoiceQueryOptions<InvoiceStats> = {},
): UseQueryResult<InvoiceStats> {
  const scope = accountScope(sellerAddress);
  return useQuery<InvoiceStats>({
    key: invoiceKeys.stats(scope),
    fetcher: async (signal) => {
      const result = await invoiceApi.getStats(sellerAddress ?? undefined, { signal });
      return result.data[0] ?? EMPTY_STATS;
    },
    enabled: options.enabled ?? Boolean(sellerAddress),
    staleTime: options.staleTime,
    refetchInterval: options.refetchInterval,
  });
}

export function usePaymentInfo(
  id: string,
  viewerAddress: string | null | undefined,
  options: InvoiceQueryOptions<PaymentInfo> = {},
): UseQueryResult<PaymentInfo> {
  const scope = accountScope(viewerAddress);
  return useQuery<PaymentInfo>({
    key: invoiceKeys.paymentInfo(scope, id),
    fetcher: async (signal) => {
      const result = await invoiceApi.getPaymentInfo(id, { signal });
      return result.data;
    },
    enabled: options.enabled ?? Boolean(id),
    staleTime: options.staleTime,
    refetchInterval: options.refetchInterval,
  });
}

/** Seller-only append-only status trail. */
export function useInvoiceHistory(
  id: string,
  sellerAddress: string | null | undefined,
  options: InvoiceQueryOptions<InvoiceHistoryEntry[]> = {},
): UseQueryResult<InvoiceHistoryEntry[]> {
  const scope = accountScope(sellerAddress);
  return useQuery<InvoiceHistoryEntry[]>({
    key: invoiceKeys.history(scope, id),
    fetcher: async (signal) => {
      const result = await invoiceApi.getHistory(id, sellerAddress ?? undefined, { signal });
      return result.data;
    },
    enabled: options.enabled ?? Boolean(id && sellerAddress),
    staleTime: options.staleTime,
    refetchInterval: options.refetchInterval,
  });
}

/* ── Invalidation helpers ────────────────────────────────────────────── */

interface AffectedKeys {
  id: string;
  sellerPublicKey: string;
  lists?: boolean;
  stats?: boolean;
  history?: boolean;
  paymentInfo?: boolean;
}

function affectedPredicate(affected: AffectedKeys) {
  const { id, sellerPublicKey } = affected;
  return (key: QueryKey): boolean =>
    // The seller-scope detail is set from the mutation response; detail
    // entries under other scopes (e.g. the pay page) must revalidate.
    (isInvoiceDetailKey(key, id) && key[1] !== sellerPublicKey) ||
    (affected.lists === true && isInvoiceListKey(key, sellerPublicKey)) ||
    (affected.stats === true && isInvoiceStatsKey(key, sellerPublicKey)) ||
    (affected.history === true && isInvoiceHistoryKey(key, id)) ||
    (affected.paymentInfo === true && isPaymentInfoKey(key, id));
}

async function settleMutation(
  client: QueryClient,
  affected: AffectedKeys,
  updated?: Invoice,
): Promise<void> {
  if (updated) {
    client.setQueryData(invoiceKeys.detail(affected.sellerPublicKey, affected.id), updated);
  }
  await client.invalidateWhere(affectedPredicate(affected));
}

/** Invalidate a seller's lists and stats (e.g. after a backup import). */
export async function invalidateSellerInvoiceQueries(
  client: QueryClient,
  sellerPublicKey: string,
): Promise<void> {
  await client.invalidateWhere(
    (key) => isInvoiceListKey(key, sellerPublicKey) || isInvoiceStatsKey(key, sellerPublicKey),
  );
}

/* ── Optimistic status mutations (void, mark-uncollectible) ─────────── */

function optimisticStatus(
  client: QueryClient,
  id: string,
  sellerPublicKey: string,
  status: InvoiceStatus,
): EntrySnapshot[] {
  // A fetch started before the mutation must not overwrite the
  // optimistic value when it lands.
  client.cancelQueries(
    (key) => isInvoiceDetailKey(key, id) || isInvoiceListKey(key, sellerPublicKey),
  );
  return [
    ...client.updateWhere<Invoice>(
      (key) => isInvoiceDetailKey(key, id),
      (invoice) => ({ ...invoice, status }),
    ),
    ...client.updateWhere<InvoiceListPage>(
      (key) => isInvoiceListKey(key, sellerPublicKey),
      (page) => ({
        ...page,
        invoices: page.invoices.map((invoice) =>
          invoice.id === id ? { ...invoice, status } : invoice,
        ),
      }),
    ),
  ];
}

async function rollbackOptimistic(
  client: QueryClient,
  snapshots: EntrySnapshot[] | undefined,
  affected: AffectedKeys,
): Promise<void> {
  if (snapshots) client.rollback(snapshots);
  // Resync after the rollback: if the server rejected the change
  // because the invoice moved on (just paid), the refetch shows the
  // server's truth instead of the pre-mutation snapshot.
  await client.invalidateWhere(
    (key) => isInvoiceDetailKey(key, affected.id) || affectedPredicate(affected)(key),
  );
}

export interface InvoiceMutationVariables {
  id: string;
  sellerPublicKey: string;
}

export function useVoidInvoice(): UseMutationResult<Invoice, InvoiceMutationVariables> {
  const client = useQueryClient();
  return useMutation<Invoice, InvoiceMutationVariables, EntrySnapshot[]>({
    mutationFn: async ({ id, sellerPublicKey }) =>
      (await invoiceApi.cancel(id, sellerPublicKey)).data,
    onMutate: ({ id, sellerPublicKey }) =>
      optimisticStatus(client, id, sellerPublicKey, 'CANCELLED'),
    onSuccess: async (invoice, { id, sellerPublicKey }) =>
      settleMutation(
        client,
        { id, sellerPublicKey, lists: true, stats: true, history: true },
        invoice,
      ),
    onError: async (_error, { id, sellerPublicKey }, snapshots) =>
      rollbackOptimistic(client, snapshots, {
        id,
        sellerPublicKey,
        lists: true,
        stats: true,
        history: true,
      }),
  });
}

export function useMarkUncollectible(): UseMutationResult<Invoice, InvoiceMutationVariables> {
  const client = useQueryClient();
  return useMutation<Invoice, InvoiceMutationVariables, EntrySnapshot[]>({
    mutationFn: async ({ id, sellerPublicKey }) =>
      (await invoiceApi.markUncollectible(id, sellerPublicKey)).data,
    onMutate: ({ id, sellerPublicKey }) =>
      optimisticStatus(client, id, sellerPublicKey, 'UNCOLLECTIBLE'),
    onSuccess: async (invoice, { id, sellerPublicKey }) =>
      settleMutation(
        client,
        { id, sellerPublicKey, lists: true, stats: true, history: true },
        invoice,
      ),
    onError: async (_error, { id, sellerPublicKey }, snapshots) =>
      rollbackOptimistic(client, snapshots, {
        id,
        sellerPublicKey,
        lists: true,
        stats: true,
        history: true,
      }),
  });
}

/* ── Other mutations ─────────────────────────────────────────────────── */

export interface DuplicateInvoiceVariables extends InvoiceMutationVariables {
  copyCustomerEmail?: boolean;
}

export function useDuplicateInvoice(): UseMutationResult<
  DuplicateInvoiceResult,
  DuplicateInvoiceVariables
> {
  const client = useQueryClient();
  return useMutation<DuplicateInvoiceResult, DuplicateInvoiceVariables>({
    mutationFn: async ({ id, sellerPublicKey, copyCustomerEmail }) =>
      (await invoiceApi.duplicate(id, { sellerPublicKey, copyCustomerEmail })).data,
    onSuccess: async (result, { sellerPublicKey }) => {
      if (result.invoice?.id) {
        client.setQueryData(invoiceKeys.detail(sellerPublicKey, result.invoice.id), result.invoice);
      }
      await client.invalidateWhere(
        (key) => isInvoiceListKey(key, sellerPublicKey) || isInvoiceStatsKey(key, sellerPublicKey),
      );
    },
  });
}

export interface ExtendExpiryVariables extends InvoiceMutationVariables {
  expiresAt: string;
}

export function useExtendExpiry(): UseMutationResult<Invoice, ExtendExpiryVariables> {
  const client = useQueryClient();
  return useMutation<Invoice, ExtendExpiryVariables>({
    mutationFn: async ({ id, sellerPublicKey, expiresAt }) =>
      (await invoiceApi.extendExpiry(id, { sellerPublicKey, expiresAt })).data,
    onSuccess: async (invoice, { id, sellerPublicKey }) =>
      settleMutation(client, { id, sellerPublicKey, lists: true, history: true }, invoice),
  });
}

export interface UpdateDescriptionVariables extends InvoiceMutationVariables {
  description: string;
}

export function useUpdateInvoiceDescription(): UseMutationResult<
  Invoice,
  UpdateDescriptionVariables
> {
  const client = useQueryClient();
  return useMutation<Invoice, UpdateDescriptionVariables>({
    mutationFn: async ({ id, sellerPublicKey, description }) =>
      (await invoiceApi.updateDescription(id, { sellerPublicKey, description })).data,
    onSuccess: async (invoice, { id, sellerPublicKey }) =>
      settleMutation(client, { id, sellerPublicKey, lists: true }, invoice),
  });
}

export interface RefundInvoiceVariables extends InvoiceMutationVariables {
  refundTxHash: string;
  /** Classic refunds name the payment being reversed and the amount. */
  paymentTxHash?: string;
  refundAmount?: string;
}

export function useRefundInvoice(): UseMutationResult<Invoice, RefundInvoiceVariables> {
  const client = useQueryClient();
  return useMutation<Invoice, RefundInvoiceVariables>({
    mutationFn: async ({ id, sellerPublicKey, refundTxHash, paymentTxHash, refundAmount }) =>
      (await invoiceApi.refund(id, {
        sellerPublicKey,
        refundTxHash,
        ...(paymentTxHash !== undefined ? { paymentTxHash } : {}),
        ...(refundAmount !== undefined ? { refundAmount } : {}),
      })).data,
    onSuccess: async (invoice, { id, sellerPublicKey }) =>
      settleMutation(
        client,
        {
          id,
          sellerPublicKey,
          lists: true,
          stats: true,
          history: true,
          paymentInfo: true,
        },
        invoice,
      ),
  });
}

export interface AnchorInvoiceVariables extends InvoiceMutationVariables {
  digest: string;
  scheme?: string;
  txHash: string;
}

export function useAnchorInvoice(): UseMutationResult<Invoice, AnchorInvoiceVariables> {
  const client = useQueryClient();
  return useMutation<Invoice, AnchorInvoiceVariables>({
    mutationFn: async ({ id, sellerPublicKey, digest, scheme, txHash }) => {
      const result = await invoiceApi.anchorProof(id, { digest, scheme, txHash, sellerPublicKey });
      // The anchor route can answer 200 with success:false while the
      // transaction is not ingested yet; surface it as a retryable failure.
      if (!result.success) {
        throw new Error(`${result.error} (retry in ${result.retryAfterSeconds}s)`);
      }
      return result.data;
    },
    // Anchoring changes only the detail (anchoringTxHash); status,
    // lists and stats are unaffected.
    onSuccess: async (invoice, { id, sellerPublicKey }) =>
      settleMutation(client, { id, sellerPublicKey }, invoice),
  });
}

export interface VerifyPaymentVariables {
  id: string;
  txHash: string;
  payerInfo?: { payerName?: string; payerEmail?: string };
}

/** Verify a payment and fold the settled invoice into the cache. */
export function useVerifyInvoicePayment(
  viewerAddress: string | null | undefined,
): UseMutationResult<Invoice, VerifyPaymentVariables> {
  const client = useQueryClient();
  const scope = accountScope(viewerAddress);
  return useMutation<Invoice, VerifyPaymentVariables>({
    mutationFn: async ({ id, txHash, payerInfo }) => {
      const result = payerInfo
        ? await invoiceApi.verify(id, txHash, payerInfo)
        : await invoiceApi.verify(id, txHash);
      // Main's Horizon-freshness gate can answer 200 with success:false
      // (TX_PENDING_INGESTION); surface it as a failure so nothing is
      // folded into the cache and the page shows the verify error.
      if (result.success === false) throw new Error(result.error);
      return result.data;
    },
    onSuccess: async (invoice, { id }) => {
      client.setQueryData(invoiceKeys.detail(scope, id), invoice);
      await client.invalidateWhere(
        (key) =>
          (isInvoiceDetailKey(key, id) && key[1] !== scope) ||
          isPaymentInfoKey(key, id) ||
          isInvoiceHistoryKey(key, id) ||
          (invoice.sellerPublicKey
            ? isInvoiceListKey(key, invoice.sellerPublicKey) ||
              isInvoiceStatsKey(key, invoice.sellerPublicKey)
            : false),
      );
    },
  });
}

/* ── Realtime events ─────────────────────────────────────────────────── */

/**
 * Realtime invoice events (the SSE streams behind
 * `lib/useInvoiceEvents.ts`, and the Horizon payment stream on the pay
 * page) funnel through here: they update or invalidate cache entries
 * instead of triggering component-level reloads. Pages map a stream
 * event to `invoice.changed` (refetch exactly the affected entries);
 * a caller that already holds the fresh invoice can pass
 * `invoice.updated` to fold it in without a request.
 */
export type InvoiceRealtimeEvent =
  | { type: 'invoice.updated'; invoice: Invoice }
  | {
      type: 'invoice.changed' | 'invoice.deleted';
      invoiceId: string;
      sellerPublicKey?: string;
    };

export function applyInvoiceRealtimeEvent(client: QueryClient, event: InvoiceRealtimeEvent): void {
  if (event.type === 'invoice.updated') {
    const { invoice } = event;
    // Merge so private contact fields already cached for the owning
    // seller survive a public-DTO event that omits them.
    client.updateWhere<Invoice>(
      (key) => isInvoiceDetailKey(key, invoice.id),
      (previous) => ({ ...previous, ...invoice }),
    );
    if (invoice.sellerPublicKey) {
      client.updateWhere<InvoiceListPage>(
        (key) => isInvoiceListKey(key, invoice.sellerPublicKey),
        (page) => ({
          ...page,
          invoices: page.invoices.map((entry) =>
            entry.id === invoice.id ? { ...entry, ...invoice } : entry,
          ),
        }),
      );
    }
    void client.invalidateWhere(
      (key) =>
        isPaymentInfoKey(key, invoice.id) ||
        isInvoiceHistoryKey(key, invoice.id) ||
        (invoice.sellerPublicKey ? isInvoiceStatsKey(key, invoice.sellerPublicKey) : false),
    );
    return;
  }

  const { invoiceId, sellerPublicKey } = event;
  void client.invalidateWhere(
    (key) =>
      isInvoiceDetailKey(key, invoiceId) ||
      isPaymentInfoKey(key, invoiceId) ||
      isInvoiceHistoryKey(key, invoiceId) ||
      (sellerPublicKey
        ? isInvoiceListKey(key, sellerPublicKey) || isInvoiceStatsKey(key, sellerPublicKey)
        : false),
  );
}
