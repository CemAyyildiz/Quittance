// Mock API - for testing the UI without a backend

import { buildStellarPaymentUri } from '@/lib/stellar-payment-uri';

const delay = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error('Mock request was aborted');
      error.name = 'AbortError';
      reject(error);
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        const error = new Error('Mock request was aborted');
        error.name = 'AbortError';
        reject(error);
      },
      { once: true },
    );
  });

type MockInvoice = {
  id: string;
  amount: number;
  lineItems?: Array<{ label: string; quantity: number; unitPrice: number }>;
  assetCode: string;
  assetIssuer?: string;
  description: string;
  customerName: string;
  customerEmail?: string;
  status: string;
  memo: string;
  sellerPublicKey: string;
  createdAt: string;
  paidAt?: string;
  expiresAt: string;
  paymentTxHash?: string;
  payerPublicKey?: string;
  refundTxHash?: string;
  refundedAt?: string;
};

// Mock invoice data
const mockInvoices: MockInvoice[] = [
  {
    id: '1',
    amount: 100.50,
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
  },
  {
    id: '2',
    amount: 250.00,
    assetCode: 'XLM',
    assetIssuer: undefined,
    description: 'Logo design',
    customerName: 'Jane Smith',
    status: 'PENDING',
    memo: 'INV-DEMO-002',
    sellerPublicKey: 'GABC123EXAMPLE456',
    createdAt: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString(),
    expiresAt: new Date(Date.now() + 6 * 24 * 60 * 60 * 1000).toISOString(),
  },
  {
    id: '3',
    amount: 75.25,
    assetCode: 'XLM',
    assetIssuer: undefined,
    description: 'Consulting fee',
    customerName: 'David Miller',
    status: 'PENDING',
    memo: 'INV-DEMO-003',
    sellerPublicKey: 'GABC123EXAMPLE456',
    createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    expiresAt: new Date(Date.now() + 6.8 * 24 * 60 * 60 * 1000).toISOString(),
  },
  {
    id: '4',
    amount: 500.00,
    assetCode: 'USDC',
    assetIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    description: 'Mobile app development',
    customerName: 'Sarah Johnson',
    status: 'EXPIRED',
    memo: 'INV-DEMO-004',
    sellerPublicKey: 'GABC123EXAMPLE456',
    createdAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
    expiresAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
  },
];

/** Completed mock batches by `${seller}|${key}`, for idempotent replay. */
const mockBatchIdempotency = new Map<
  string,
  { fingerprint: string; result: { success: true; data: any } }
>();

export const mockInvoiceApi = {
  create: async (data: any, _options?: { idempotencyKey?: string }) => {
    await delay(1000); // Simulate network delay
    
    const newInvoice = {
      id: Math.random().toString(36).substr(2, 9),
      ...data,
      status: 'PENDING',
      memo: `INV-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substr(2, 4).toUpperCase()}`,
      sellerPublicKey: 'GABC123EXAMPLE456789',
      assetIssuer: data.assetIssuer,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + (data.expiresInDays || 7) * 24 * 60 * 60 * 1000).toISOString(),
    };

    mockInvoices.unshift(newInvoice);

    const paymentUrl = `${window.location.origin}/pay/${newInvoice.id}`;
    const qrCode = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const stellarPaymentUri = buildStellarPaymentUri(
      newInvoice.sellerPublicKey,
      newInvoice.amount.toString(),
      newInvoice.assetCode,
      newInvoice.memo,
      newInvoice.assetIssuer
    );

    return {
      success: true,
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
  createBatch: async (
    sellerPublicKey: string,
    invoices: any[],
    options?: { idempotencyKey?: string },
  ) => {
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

    invoices.forEach((row: any, index: number) => {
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
    const created = invoices.map((row: any, index: number) => {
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
      const invoice: MockInvoice = {
        id: Math.random().toString(36).slice(2, 11),
        amount: Number(row.amount),
        assetCode: (row.assetCode || 'XLM').toUpperCase(),
        assetIssuer:
          (row.assetCode || 'XLM').toUpperCase() === 'XLM' ? undefined : row.assetIssuer,
        description: row.description || '',
        customerName: row.customerName || '',
        customerEmail: row.customerEmail,
        status: 'PENDING',
        memo,
        sellerPublicKey,
        createdAt: new Date().toISOString(),
        expiresAt:
          row.expiresAt ||
          new Date(Date.now() + (row.expiresInDays || 7) * 24 * 60 * 60 * 1000).toISOString(),
      };
      return {
        invoice,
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
    const invoice = mockInvoices.find(inv => inv.id === id);
    
    if (!invoice) {
      throw new Error('Invoice not found');
    }

    return {
      success: true,
      data: invoice,
    };
  },

  getAll: async (params?: any, options?: { signal?: AbortSignal }) => {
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
      success: true,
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
      success: true,
      data: invoice
        ? [{ status: 'CREATED', at: invoice.createdAt }]
        : [],
    };
  },

  getProofDigest: async (_id: string, _sellerPublicKey: string) => {
    await delay(200);
    return { success: true, data: { invoiceId: _id, digest: '', contractId: null } };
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
    return { success: true, data: { invoiceId: id, digest, contractId: null } };
  },

  anchorProof: async (_id: string, _payload: any) => {
    await delay(200);
    return { success: true, data: {} };
  },

  getPaymentInfo: async (id: string, options?: { signal?: AbortSignal }) => {
    await delay(500, options?.signal);
    const invoice = mockInvoices.find(inv => inv.id === id);
    
    if (!invoice) {
      throw new Error('Invoice not found');
    }

    const paymentUrl = `${window.location.origin}/pay/${invoice.id}`;
    const qrCode = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const stellarPaymentUri = buildStellarPaymentUri(
      invoice.sellerPublicKey,
      invoice.amount.toString(),
      invoice.assetCode,
      invoice.memo,
      (invoice as any).assetIssuer
    );

    return {
      success: true,
      data: {
        paymentUrl,
        qrCode,
        stellarQrCode: qrCode,
        stellarPaymentUri,
        invoice,
      },
    };
  },

  cancel: async (id: string, sellerPublicKey: string) => {
    await delay(500);
    const invoice = mockInvoices.find(inv => inv.id === id);

    if (!invoice || invoice.sellerPublicKey !== sellerPublicKey) {
      throw new Error('Only the owning seller can void this invoice');
    }

    if (invoice.status === 'CANCELLED') {
      return { success: true, data: invoice };
    }
    if (invoice.status !== 'PENDING') {
      throw new Error('Only a pending invoice can be voided');
    }

    invoice.status = 'CANCELLED';

    return {
      success: true,
      data: invoice,
    };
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
      success: true,
      data: { invoice: duplicate, paymentUrl, stellarPaymentUri },
    };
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
    return { success: true, data: invoice };
  },

  extendExpiry: async (id: string, data: { sellerPublicKey: string; expiresAt: string }) => {
    await delay(500);
    const invoice = mockInvoices.find((inv) => inv.id === id);
    if (!invoice || invoice.sellerPublicKey !== data.sellerPublicKey) {
      throw new Error('Only the owning seller can extend this invoice');
    }
    if (invoice.status !== 'PENDING') {
      throw new Error('Only a pending invoice can be extended');
    }
    invoice.expiresAt = data.expiresAt;
    return { success: true, data: invoice };
  },

  refund: async (id: string, data: { sellerPublicKey: string; refundTxHash: string }) => {
    await delay(500);
    const invoice = mockInvoices.find(inv => inv.id === id);
    if (!invoice || invoice.status !== 'PAID' || invoice.sellerPublicKey !== data.sellerPublicKey) {
      throw new Error('Invoice cannot be refunded');
    }
    invoice.status = 'REFUNDED';
    invoice.refundTxHash = data.refundTxHash;
    invoice.refundedAt = new Date().toISOString();
    return { success: true, data: invoice };
  },

  verify: async (id: string, txHash: string) => {
    await delay(1000);
    const invoice = mockInvoices.find(inv => inv.id === id);
    
    if (invoice) {
      invoice.status = 'PAID';
      invoice.paymentTxHash = txHash;
      invoice.paidAt = new Date().toISOString();
    }

    return {
      success: true,
      data: invoice,
    };
  },

  getStats: async (_sellerPublicKey?: string, options?: { signal?: AbortSignal }) => {
    await delay(500, options?.signal);
    
    const stats = {
      total_invoices: mockInvoices.length,
      paid_invoices: mockInvoices.filter(inv => inv.status === 'PAID').length,
      pending_invoices: mockInvoices.filter(inv => inv.status === 'PENDING').length,
      expired_invoices: mockInvoices.filter(inv => inv.status === 'EXPIRED').length,
      total_revenue: mockInvoices
        .filter(inv => inv.status === 'PAID')
        .reduce((sum, inv) => sum + inv.amount, 0),
      asset_code: 'XLM',
    };

    return {
      success: true,
      data: [stats],
    };
  },
};

export const mockStellarApi = {
  getAccount: async (publicKey?: string) => {
    await delay(500);
    return {
      success: true,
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

export const mockHealthCheck = async () => {
  await delay(200);
  return {
    status: 'ok (MOCK MODE)',
    timestamp: new Date().toISOString(),
    service: 'Quittance API (Mock)',
  };
};
