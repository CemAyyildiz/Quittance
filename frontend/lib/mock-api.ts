// Mock API - for testing the UI without a backend

import { buildStellarPaymentUri } from '@/lib/stellar-payment-uri';
import { amountToStroops, formatStroops } from '@/lib/formatStroops';
import type { HealthCheck, Invoice, InvoiceApi, InvoiceStats, ListInvoicesParams, StellarApi } from '@/lib/api-contract';
import type {
  CreateInvoiceBatchResponse,
  GetPayerReceiptResponse,
  ListInvoicesResponse,
  ListPayerReceiptsResponse,
  PayerReceipt,
} from '@/lib/generated/api-types';

/**
 * Simulated latency that honours the query cache's AbortSignal (#1265):
 * a superseded mock request rejects instead of resolving late, exactly
 * like the real API client.
 */
const delay = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

// The mock is typed against the generated backend contract (InvoiceApi), so
// any drift from the real API's shapes fails `tsc` (issue #1280).
type MockInvoice = Invoice;

const STROOPS_PER_UNIT = 10_000_000n;

/** Canonical 7-decimal string, e.g. 25.0000000. */
function canonicalAmount(value: string | number | undefined): string {
  const stroops = amountToStroops(value as string | number);
  if (!stroops) return '0.0000000';
  const n = BigInt(stroops);
  return `${n / STROOPS_PER_UNIT}.${(n % STROOPS_PER_UNIT).toString().padStart(7, '0')}`;
}

/** Trimmed decimal string for received/remaining amounts. */
function trimmedAmount(value: string | number | undefined): string {
  const fixed = canonicalAmount(value);
  return fixed.replace(/\.?0+$/, '') || '0';
}

/** Fills the server-computed DTO fields the demo rows do not spell out. */
function mockInvoice(
  fields: Omit<Invoice, 'network' | 'invoiceKey' | 'originalExpiresAt' | 'expiryExtended' | 'payments' | 'receivedAmount' | 'remainingAmount' | 'amountStroops' | 'amountNumeric' | 'refunds' | 'refundedAmount' | 'refundReference'> &
    Partial<Invoice>,
): MockInvoice {
  const paid = fields.status === 'PAID' || fields.status === 'PARTIALLY_REFUNDED' || fields.status === 'REFUNDED';
  const amount = canonicalAmount(fields.amount);
  return {
    network: 'TESTNET',
    // Mock invoices are never anchored; any 32-byte hex value will do.
    invoiceKey: '0'.repeat(64),
    originalExpiresAt: fields.expiresAt,
    expiryExtended: false,
    payments: [],
    refunds: [],
    refundedAmount: '0',
    refundReference: `QRF-MOCK-${fields.id}`,
    ...fields,
    amount,
    amountStroops: amountToStroops(amount) ?? '0',
    amountNumeric: Number(amount),
    receivedAmount: paid ? trimmedAmount(amount) : '0',
    remainingAmount: paid ? '0' : trimmedAmount(amount),
    lineItems: fields.lineItems && fields.lineItems.length > 0
      ? fields.lineItems.map((line) => ({
          ...line,
          unitPrice: canonicalAmount(line.unitPrice),
        }))
      : [{ label: fields.description || 'Item', quantity: 1, unitPrice: amount }],
  };
}

const MOCK_QR =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const mockAnchorHashes = new Map<string, string>();

function notFound(): never {
  throw new Error('Invoice not found');
}

// Mock invoice data
const mockInvoices: MockInvoice[] = [
  mockInvoice({
    id: '1',
    amount: '100.5000000',
    assetCode: 'XLM',
    assetIssuer: undefined,
    description: 'Web development service',
    customerName: 'John Doe',
    customerEmail: 'john.doe@example.com',
    status: 'PAID',
    memo: 'INV-DEMO-001',
    sellerPublicKey: 'GABC123EXAMPLE456',
    createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    paidAt: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString(),
    expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(),
    paymentTxHash: 'abc123def456ghi789',
    payerPublicKey: 'GXYZ789EXAMPLE123',
  }),
  mockInvoice({
    id: '2',
    amount: '250.0000000',
    assetCode: 'XLM',
    assetIssuer: undefined,
    description: 'Logo design',
    customerName: 'Jane Smith',
    status: 'PENDING',
    memo: 'INV-DEMO-002',
    sellerPublicKey: 'GABC123EXAMPLE456',
    createdAt: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString(),
    expiresAt: new Date(Date.now() + 6 * 24 * 60 * 60 * 1000).toISOString(),
  }),
  mockInvoice({
    id: '3',
    amount: '75.2500000',
    assetCode: 'XLM',
    assetIssuer: undefined,
    description: 'Consulting fee',
    customerName: 'David Miller',
    status: 'PENDING',
    memo: 'INV-DEMO-003',
    sellerPublicKey: 'GABC123EXAMPLE456',
    createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    expiresAt: new Date(Date.now() + 6.8 * 24 * 60 * 60 * 1000).toISOString(),
  }),
  mockInvoice({
    id: '4',
    amount: '500.0000000',
    assetCode: 'USDC',
    assetIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    description: 'Mobile app development',
    customerName: 'Sarah Johnson',
    status: 'EXPIRED',
    memo: 'INV-DEMO-004',
    sellerPublicKey: 'GABC123EXAMPLE456',
    createdAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
    expiresAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
  }),
];

/**
 * InvoiceApi plus one mock-only extra: list pagination also reports `total`
 * (the real API has cursor pagination without a total). Being a subtype of
 * InvoiceApi, it is still checked against every generated shape.
 */
type MockInvoiceApi = Omit<InvoiceApi, 'getAll'> & {
  getAll(
    _params?: ListInvoicesParams,
    _options?: { signal?: AbortSignal },
  ): Promise<ListInvoicesResponse & { pagination: ListInvoicesResponse['pagination'] & { total: number } }>;
};

/** Completed mock batches by `${seller}|${key}`, for idempotent replay. */
const mockBatchIdempotency = new Map<
  string,
  { fingerprint: string; result: CreateInvoiceBatchResponse }
>();

export const mockInvoiceApi: MockInvoiceApi = {
  getUnmatchedPayments: async (limit = 50, offset = 0) => ({
    success: true,
    data: { items: [], total: 0, openCount: 0, limit, offset },
  }),
  resolveUnmatchedPayment: async () => ({ success: true, data: {} } as never),
  applyUnmatchedPayment: async () => ({ success: true, data: {} } as never),
  lookupInvoices: async (_sellerPublicKey, _txHashes) => ({ success: true as const, data: {} }),
  create: async (data, _options) => {
    await delay(1000); // Simulate network delay

    const amount = canonicalAmount(data.amount);
    const newInvoice = mockInvoice({
      id: Math.random().toString(36).substr(2, 9),
      amount,
      lineItems: data.lineItems as any,
      assetCode: data.assetCode || 'XLM',
      assetIssuer: data.assetIssuer,
      description: data.description,
      customerName: data.customerName,
      customerEmail: data.customerEmail,
      sellerName: data.sellerName,
      status: 'PENDING',
      memo: data.memo || `INV-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substr(2, 4).toUpperCase()}`,
      sellerPublicKey: data.sellerPublicKey,
      createdAt: new Date().toISOString(),
      expiresAt: data.expiresAt ?? new Date(Date.now() + (data.expiresInDays || 7) * 24 * 60 * 60 * 1000).toISOString(),
    });

    mockInvoices.unshift(newInvoice);

    const paymentUrl = `${window.location.origin}/pay/${newInvoice.id}`;
    const qrCode = MOCK_QR;
    const stellarPaymentUri = buildStellarPaymentUri(
      newInvoice.sellerPublicKey,
      newInvoice.amount.toString(),
      newInvoice.assetCode,
      newInvoice.memo,
      newInvoice.assetIssuer
    );

    return {
      success: true as const,
      data: {
        invoice: newInvoice,
        paymentUrl,
        qrCode,
        stellarQrCode: qrCode,
        stellarPaymentUri,
      },
    };
  },

  /**
   * Atomic batch create (#1266), mirroring the backend contract: seller
   * match per row, memo uniqueness within the batch and against pending
   * mock invoices, generated memos, credit-asset issuer required, and
   * idempotent replay under the same key (a different batch under the
   * same key is a conflict). Errors carry `rowErrors` like the API body.
   */
  createBatch: async (sellerPublicKey, invoices, options) => {
    await delay(500);
    const fingerprint = JSON.stringify(invoices);
    const scope = options?.idempotencyKey
      ? `${sellerPublicKey}|${options.idempotencyKey}`
      : undefined;
    if (scope) {
      const previous = mockBatchIdempotency.get(scope);
      if (previous) {
        if (previous.fingerprint !== fingerprint) {
          throw Object.assign(
            new Error('Idempotency-Key was already used with a different batch of invoices.'),
            { code: 'IDEMPOTENCY_KEY_REUSED', rowErrors: [] },
          );
        }
        return previous.result;
      }
    }

    const pendingMemos = new Set(
      mockInvoices.filter((inv) => inv.status === 'PENDING').map((inv) => inv.memo),
    );
    const claimed = new Set<string>();
    const rowErrors: Array<{ index: number; fields: Record<string, string[]> }> = [];

    invoices.forEach((row, index: number) => {
      const fields: Record<string, string[]> = {};
      if (row.sellerPublicKey && row.sellerPublicKey !== sellerPublicKey) {
        fields.sellerPublicKey = ['Invoice seller must match the batch seller account.'];
      }
      if (!(Number(row.amount) > 0)) {
        fields.amount = ['Amount must be a positive decimal'];
      }
      const assetCode = (row.assetCode || 'XLM').toUpperCase();
      if (assetCode !== 'XLM' && !row.assetIssuer) {
        fields.assetIssuer = [`${assetCode} requires an asset issuer`];
      }
      if (row.memo) {
        if (claimed.has(row.memo)) {
          fields.memo = ['This memo is used by another row in this batch.'];
        } else if (pendingMemos.has(row.memo)) {
          fields.memo = ['This memo is already used by a pending invoice.'];
        }
        claimed.add(row.memo);
      }
      if (Object.keys(fields).length > 0) rowErrors.push({ index, fields });
    });

    if (rowErrors.length > 0) {
      throw Object.assign(new Error('Some rows are invalid; no invoices were created.'), {
        code: 'BATCH_VALIDATION_FAILED',
        rowErrors,
      });
    }

    const origin =
      typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
    const created = invoices.map((row, index: number) => {
      let memo = row.memo;
      if (!memo) {
        do {
          memo = `INV-${Date.now().toString(36).toUpperCase()}-${Math.random()
            .toString(36)
            .slice(2, 6)
            .toUpperCase()}${index}`;
        } while (pendingMemos.has(memo) || claimed.has(memo));
        claimed.add(memo);
      }
      const invoice: MockInvoice = mockInvoice({
        id: Math.random().toString(36).slice(2, 11),
        amount: canonicalAmount(row.amount),
        assetCode: (row.assetCode || 'XLM').toUpperCase(),
        assetIssuer:
          (row.assetCode || 'XLM').toUpperCase() === 'XLM' ? undefined : row.assetIssuer,
        description: row.description || '',
        customerName: row.customerName || '',
        customerEmail: row.customerEmail,
        sellerName: row.sellerName,
        sellerEmail: row.sellerEmail,
        lineItems: row.lineItems?.map((line) => ({
          ...line,
          unitPrice: canonicalAmount(line.unitPrice),
        })),
        ...(row.payees && row.payees.length > 0 ? { payees: row.payees } : {}),
        status: 'PENDING',
        memo,
        sellerPublicKey,
        createdAt: new Date().toISOString(),
        expiresAt:
          row.expiresAt ||
          new Date(Date.now() + (row.expiresInDays || 7) * 24 * 60 * 60 * 1000).toISOString(),
      });
      return {
        invoice,
        ...(row.payees && row.payees.length > 0 ? { payees: row.payees } : {}),
        paymentUrl: `${origin}/pay/${invoice.id}`,
        stellarPaymentUri: buildStellarPaymentUri(
          sellerPublicKey,
          invoice.amount.toString(),
          invoice.assetCode,
          invoice.memo,
          invoice.assetIssuer,
        ),
      };
    });
    // Insert only after every row validated: all or none, input order kept
    // in the response (the list itself is newest-first).
    for (const { invoice } of [...created].reverse()) {
      mockInvoices.unshift(invoice);
    }

    const result = {
      success: true as const,
      data: { count: created.length, invoices: created },
    };
    if (scope) mockBatchIdempotency.set(scope, { fingerprint, result });
    return result;
  },


  getById: async (id: string, _sellerPublicKey?: string, options?: { signal?: AbortSignal }) => {
    await delay(500, options?.signal);
    const invoice = mockInvoices.find(inv => inv.id === id) ?? notFound();
    return { success: true as const, data: invoice };
  },

  getAll: async (params, options) => {
    await delay(700, options?.signal);
    let filtered = [...mockInvoices];

    if (params?.status && params.status !== 'ALL') {
      filtered = filtered.filter(inv => inv.status === params.status);
    }

    const limit = params?.limit || 50;
    const cursorIndex = params?.cursor
      ? filtered.findIndex(inv => inv.id === params.cursor)
      : -1;
    const start = cursorIndex >= 0 ? cursorIndex + 1 : 0;
    const page = filtered.slice(start, start + limit);

    return {
      success: true as const,
      data: page,
      pagination: {
        limit,
        nextCursor:
          start + page.length < filtered.length ? page[page.length - 1]?.id : undefined,
        total: filtered.length,
      },
    };
  },

  getHistory: async (id: string, _sellerPublicKey?: string, options?: { signal?: AbortSignal }) => {
    await delay(200, options?.signal);
    const invoice = mockInvoices.find((inv) => inv.id === id);
    return {
      success: true as const,
      data: invoice
        ? [{ status: 'CREATED' as const, at: invoice.createdAt }]
        : [],
    };
  },

  getProofDigest: async (_id: string, _sellerPublicKey: string) => {
    await delay(200);
    return { success: true as const, data: { invoiceId: _id, scheme: 'quittance-receipt-v1' as const, digest: '', contractId: null } };
  },

  // Proof PDFs are rendered by the API server; the mock cannot produce one.
  downloadProofPdf: async (
    _id: string,
    _access: { sellerPublicKey: string; includeCustomerEmail?: boolean } | { token: string },
  ): Promise<Blob> => {
    await delay(200);
    throw new Error('Proof PDFs are rendered by the API server; they are not available in mock mode');
  },

  createProofLink: async (
    _id: string,
    _data: { sellerPublicKey?: string; ttlSeconds?: number } = {},
  ): Promise<{ success: true; data: { token: string; path: string; url?: string; expiresAt: string } }> => {
    await delay(200);
    throw new Error('Proof PDFs are rendered by the API server; they are not available in mock mode');
  },

  prepareAnchorProof: async (id: string, digest: string, _sellerPublicKey: string) => {
    await delay(200);
    return { success: true as const, data: { invoiceId: id, scheme: 'quittance-receipt-v1' as const, digest, contractId: null } };
  },

  anchorProof: async (id, payload) => {
    await delay(200);
    const invoice = mockInvoices.find((inv) => inv.id === id);
    if (!invoice) return notFound();
    mockAnchorHashes.set(id, payload.txHash);
    return { success: true as const, data: invoice };
  },

  getAnchorProof: async (id: string) => {
    await delay(200);
    return {
      success: true as const,
      data: {
        invoiceId: id,
        digest: '',
        root: '',
        txHash: '',
        leafIndex: 0,
        leafCount: 1,
        proof: [],
        contractId: null,
      },
    };
  },

  prepareBatchAnchor: async (invoiceIds: string[]) => {
    await delay(200);
    return {
      success: true as const,
      data: {
        seller: '',
        root: '',
        leafCount: invoiceIds.length,
        leaves: invoiceIds.map((invoiceId, index) => ({ invoiceId, digest: '', index, proof: [] })),
        contractId: null,
      },
    };
  },

  anchorBatch: async (payload) => {
    await delay(200);
    return {
      success: true as const,
      data: {
        root: '',
        leafCount: payload.invoiceIds.length,
        txHash: payload.txHash,
        invoices: mockInvoices.filter((inv) => payload.invoiceIds.includes(inv.id)),
      },
    };
  },

  verifyAnchor: async (id: string, _sellerPublicKey: string) => {
    await delay(200);
    const invoice = mockInvoices.find((inv) => inv.id === id);
    const txHash = mockAnchorHashes.get(id);
    if (!invoice || !txHash) {
      throw new Error('Invoice has no recorded anchor');
    }
    return {
      success: true as const,
      data: { verified: true, txHash },
    };
  },

  getPaymentInfo: async (id: string, options?: { signal?: AbortSignal }) => {
    await delay(500, options?.signal);
    const invoice = mockInvoices.find(inv => inv.id === id) ?? notFound();

    const paymentUrl = `${window.location.origin}/pay/${invoice.id}`;
    const qrCode = MOCK_QR;
    const stellarPaymentUri = buildStellarPaymentUri(
      invoice.sellerPublicKey,
      invoice.amount.toString(),
      invoice.assetCode,
      invoice.memo,
      invoice.assetIssuer
    );

    return {
      success: true as const,
      data: {
        paymentUrl,
        qrCode,
        stellarQrCode: qrCode,
        stellarPaymentUri,
        invoice,
      },
    };
  },

  updateDescription: async (id: string, data: { sellerPublicKey: string; description: string }) => {
    await delay(300);
    const invoice = mockInvoices.find(inv => inv.id === id);
    if (!invoice || invoice.sellerPublicKey !== data.sellerPublicKey) {
      throw new Error('Only the owning seller can edit this invoice');
    }
    if (invoice.status !== 'PENDING') {
      throw new Error('Only a pending invoice can be edited');
    }
    invoice.description = data.description;
    return { success: true as const, data: invoice };
  },

  cancel: async (id: string, sellerPublicKey: string) => {
    await delay(500);
    const invoice = mockInvoices.find(inv => inv.id === id);

    if (!invoice || invoice.sellerPublicKey !== sellerPublicKey) {
      throw new Error('Only the owning seller can void this invoice');
    }

    if (invoice.status === 'CANCELLED') {
      return { success: true as const, data: invoice };
    }
    if (invoice.status !== 'PENDING') {
      throw new Error('Only a pending invoice can be voided');
    }

    invoice.status = 'CANCELLED';

    return { success: true as const, data: invoice };
  },

  duplicate: async (
    id: string,
    data: { sellerPublicKey: string; copyCustomerEmail?: boolean },
  ) => {
    await delay(500);
    const invoice = mockInvoices.find((inv) => inv.id === id);
    if (!invoice || invoice.sellerPublicKey !== data.sellerPublicKey) {
      throw new Error('Only the owning seller can duplicate this invoice');
    }

    const duplicate: MockInvoice = {
      ...invoice,
      id: Math.random().toString(36).slice(2, 11),
      status: 'PENDING',
      memo: `INV-${Date.now().toString(36).toUpperCase()}`,
      customerEmail: data.copyCustomerEmail ? invoice.customerEmail : undefined,
      createdAt: new Date().toISOString(),
      paidAt: undefined,
      paymentTxHash: undefined,
      payerPublicKey: undefined,
      refundTxHash: undefined,
      refundedAt: undefined,
    };
    mockInvoices.unshift(duplicate);

    const paymentUrl = `${window.location.origin}/pay/${duplicate.id}`;
    const stellarPaymentUri = buildStellarPaymentUri(
      duplicate.sellerPublicKey,
      duplicate.amount.toString(),
      duplicate.assetCode,
      duplicate.memo,
      duplicate.assetIssuer,
    );
    return {
      success: true as const,
      data: { invoice: duplicate, paymentUrl, stellarPaymentUri },
    };
  },

  // Was missing from the mock entirely (drift caught by typing it as InvoiceApi).
  extendExpiry: async (id: string, data: { sellerPublicKey: string; expiresAt: string }) => {
    await delay(500);
    const invoice = mockInvoices.find((inv) => inv.id === id);
    if (!invoice || invoice.sellerPublicKey !== data.sellerPublicKey) {
      throw new Error('Only the owning seller can extend this invoice');
    }
    if (invoice.expiryExtended) throw new Error('Invoice expiry can only be extended once');
    invoice.expiresAt = data.expiresAt;
    invoice.expiryExtended = true;
    if (invoice.status === 'EXPIRED') invoice.status = 'PENDING';
    return { success: true as const, data: invoice };
  },

  // The mock has no mail server: behave like a server without SMTP so the UI
  // uses its mailto: fallback.
  sendEmail: async (
    _id: string,
    _data: { sellerPublicKey: string; template?: 'invoice_issued' | 'payment_reminder' | 'receipt'; resend?: boolean },
  ): Promise<{ success: true; data: { messageId: string; template: string; status: string; duplicate: boolean } }> => {
    await delay(200);
    throw Object.assign(new Error('Email is not configured on this server'), {
      response: { status: 503, data: { success: false, code: 'SMTP_NOT_CONFIGURED' } },
    });
  },

  markUncollectible: async (id: string, sellerPublicKey: string) => {
    await delay(500);
    const invoice = mockInvoices.find((inv) => inv.id === id);
    if (!invoice || invoice.sellerPublicKey !== sellerPublicKey) {
      throw new Error('Only the owning seller can mark this invoice uncollectible');
    }
    if (invoice.status !== 'PENDING' && invoice.status !== 'UNCOLLECTIBLE') {
      throw new Error('Only a pending invoice can be marked uncollectible');
    }

    invoice.status = 'UNCOLLECTIBLE';
    return { success: true as const, data: invoice };
  },

  refund: async (id, data) => {
    await delay(500);
    const invoice = mockInvoices.find(inv => inv.id === id);
    if (
      invoice &&
      invoice.sellerPublicKey === data.sellerPublicKey &&
      invoice.settlement === 'escrow' &&
      invoice.status === 'ESCROWED'
    ) {
      // An escrow refund returns the whole escrowed amount in one contract call.
      invoice.status = 'REFUNDED';
      invoice.refundTxHash = data.refundTxHash;
      invoice.refundedAt = new Date().toISOString();
      return { success: true as const, data: invoice, message: 'Escrow refund verified on Soroban' };
    }
    const paymentTxHash = data.paymentTxHash;
    const payment = invoice?.payments?.find((item) => item.txHash === paymentTxHash) ??
      (invoice && invoice.paymentTxHash === paymentTxHash && invoice.payerPublicKey
        ? { txHash: invoice.paymentTxHash, payerPublicKey: invoice.payerPublicKey, amount: String(invoice.amount) }
        : undefined);
    if (!invoice || !paymentTxHash || !payment || !['PAID', 'PARTIALLY_REFUNDED'].includes(invoice.status) || invoice.sellerPublicKey !== data.sellerPublicKey) {
      throw new Error('Invoice cannot be refunded');
    }
    const amountStroops = amountToStroops(String(data.refundAmount));
    if (!amountStroops || BigInt(amountStroops) <= 0n) {
      throw new Error('Refund amount exceeds the selected payment');
    }
    const refundedForPayment = invoice.refunds
      .filter((item) => item.paymentTxHash === paymentTxHash)
      .reduce((sum, item) => sum + BigInt(amountToStroops(String(item.amount)) ?? '0'), 0n);
    const paymentStroops = BigInt(amountToStroops(String(payment.amount)) ?? '0');
    if (refundedForPayment + BigInt(amountStroops) > paymentStroops) {
      throw new Error('Refund amount exceeds the selected payment');
    }
    const refundedAt = new Date().toISOString();
    const amount = trimmedAmount(data.refundAmount);
    invoice.refunds = [...invoice.refunds, {
      txHash: data.refundTxHash,
      paymentTxHash: paymentTxHash,
      amount,
      ledger: 1,
      refundedAt,
    }];
    const totalRefunded = invoice.refunds.reduce(
      (sum, item) => sum + BigInt(amountToStroops(String(item.amount)) ?? '0'),
      0n,
    );
    invoice.refundedAmount = trimmedAmount(String(Number(totalRefunded) / 1e7));
    invoice.refundTxHash = data.refundTxHash;
    invoice.refundedAt = refundedAt;
    invoice.status = totalRefunded === BigInt(amountToStroops(String(invoice.amount)) ?? '0')
      ? 'REFUNDED'
      : 'PARTIALLY_REFUNDED';
    return { success: true as const, data: invoice, message: 'Refund verified on Stellar' };
  },

  confirmEscrow: async (id: string, data: { sellerPublicKey: string; txHash: string }) => {
    await delay(300);
    const invoice = mockInvoices.find((inv) => inv.id === id);
    if (!invoice) notFound();
    if (invoice.sellerPublicKey !== data.sellerPublicKey) {
      throw new Error('Only the owning seller can confirm escrow creation');
    }
    invoice.settlement = 'escrow';
    invoice.escrowCreateTxHash = data.txHash;
    return { success: true as const, data: invoice };
  },

  verify: async (id: string, txHash: string) => {
    await delay(1000);
    const invoice = mockInvoices.find(inv => inv.id === id) ?? notFound();
    invoice.status = 'PAID';
    invoice.paymentTxHash = txHash;
    invoice.paidAt = new Date().toISOString();
    invoice.receivedAmount = trimmedAmount(invoice.amount);
    invoice.remainingAmount = '0';

    return { success: true as const, data: invoice, message: 'Payment verified on Stellar' };
  },

  verifyClaimable: async (id: string) => {
    await delay(500);
    const invoice = mockInvoices.find(inv => inv.id === id) ?? notFound();
    return { success: true as const, data: invoice, message: 'Claimable state recorded' };
  },

  getStats: async (_sellerPublicKey?: string, options?: { signal?: AbortSignal }) => {
    await delay(500, options?.signal);
    
    const stats: InvoiceStats = {
      total_invoices: mockInvoices.length,
      paid_invoices: mockInvoices.filter(inv => inv.status === 'PAID').length,
      pending_invoices: mockInvoices.filter(inv => inv.status === 'PENDING').length,
      expired_invoices: mockInvoices.filter(inv => inv.status === 'EXPIRED').length,
      uncollectible_invoices: mockInvoices.filter(inv => inv.status === 'UNCOLLECTIBLE').length,
      total_revenue: Number(
        formatStroops(
          mockInvoices
            .filter(inv => inv.status === 'PAID')
            .reduce((sum, inv) => sum + BigInt(inv.amountStroops), 0n),
          'en-US',
        ).replace(/,/g, ''),
      ),
      asset_code: 'XLM',
    };

    return { success: true as const, data: [stats] };
  },
};

export const mockStellarApi: StellarApi = {
  getAccount: async (publicKey?: string) => {
    await delay(500);
    return {
      success: true as const,
      data: {
        publicKey: publicKey || 'GABC123EXAMPLE456',
        balances: [
          { assetCode: 'XLM', balance: '1234.5678900' },
          { assetCode: 'USDC', balance: '500.00' },
        ],
        sequence: '123456789',
        subentryCount: 5,
      },
    };
  },

  getPayments: async (publicKey?: string, limit?: number) => {
    await delay(500);
    return {
      success: true,
      data: [],
    };
  },

  getTransaction: async (hash: string) => {
    await delay(500);
    return {
      success: true,
      data: {
        transaction: {
          hash,
          memo: 'INV-DEMO-001',
          successful: true,
        },
        operations: [],
      },
    };
  },

  verifyPayment: async (txHash: string, memo: string, amount: string) => {
    await delay(500);
    return {
      success: true,
      data: {
        isValid: true,
        txHash,
        memo,
        amount,
      },
    };
  },
};

/** Receipts of the demo wallet: every paid or refunded mock invoice. */
function mockReceipt(invoice: MockInvoice): PayerReceipt {
  return { ...invoice, customerEmail: undefined, sellerEmail: undefined, payerContribution: String(invoice.amount) };
}

export const mockPayerApi = {
  list: async (params?: { limit?: number; offset?: number }): Promise<ListPayerReceiptsResponse> => {
    await delay(300);
    const paid = mockInvoices.filter((invoice) => invoice.status === 'PAID' || invoice.status === 'REFUNDED');
    const offset = params?.offset ?? 0;
    const limit = params?.limit ?? 50;
    return {
      success: true,
      data: paid.slice(offset, offset + limit).map(mockReceipt),
      pagination: { limit, offset, total: paid.length },
    };
  },
  getById: async (id: string): Promise<GetPayerReceiptResponse> => {
    await delay(200);
    return { success: true, data: mockReceipt(mockInvoices.find((invoice) => invoice.id === id) ?? notFound()) };
  },
};

export const mockHealthCheck: HealthCheck = async () => {
  await delay(200);
  return {
    status: 'ok (MOCK MODE)',
    timestamp: new Date().toISOString(),
    service: 'Quittance API (Mock)',
  };
};
