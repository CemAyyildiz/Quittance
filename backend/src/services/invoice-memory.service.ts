// Invoice service with in-memory storage
import {
  MAX_MEMO_GENERATION_ATTEMPTS,
  MemoError,
  generateInvoiceMemo,
  validateMemoByteLength,
} from '../utils/memo';
import { CreateInvoiceInput, stellarPublicKeySchema } from '../utils/validation';
import { assertCanExtendExpiry } from '../utils/invoice-expiry';
import { getStorage } from '../storage/storage-factory';
import type { InvoiceStore } from '../storage/storage-factory';
import type { Invoice, InvoiceStatus, StatusEvent, StatusEventStatus } from '../storage/memory-storage';
import memoryStorage from '../storage/memory-storage';
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '../utils/parse-pagination';
import { normalizeAssetCode, NATIVE_ASSET_CODE } from '../utils/asset-helpers';
import { extractBaseAddress, StrKey } from '@stellar/stellar-sdk';
import { AnchorError, AnchorErrorCode, canonicalDigestMatches } from '../utils/canonical-proof';
import { queueInvoicePaidWebhook } from './webhook.service';

export interface BackupInvoiceRow {
  id: string;
  sellerPublicKey: string;
  sellerName?: string;
  sellerMuxedAddress?: string;
  amount: number;
  lineItems?: Array<{ label: string; quantity: number; unitPrice: number }>;
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  description?: string;
  customerName?: string;
  customerEmail?: string;
  status?: InvoiceStatus;
  paymentTxHash?: string;
  payerPublicKey?: string;
  ledger?: number;
  refundTxHash?: string;
  refundedAt?: Date | string;
  refundLedger?: number;
  anchoringTxHash?: string;
  payments?: Array<{
    txHash: string;
    amount: string;
    payerPublicKey: string;
    ledger: number;
    paidAt: Date | string;
  }>;
  receivedAmount?: string;
  createdAt: Date | string;
  paidAt?: Date | string;
  expiresAt: Date | string;
  originalExpiresAt?: Date | string;
  expiryExtended?: boolean;
}

export interface ImportInvoicesResult {
  imported: number;
  skipped: number;
  skippedIds: string[];
  rejected: number;
  rejectedIds: string[];
}

class InvoiceMemoryService {
  // Serializes creation so the memo check and the insert cannot interleave
  // with another request using the same memo.
  private createQueue: Promise<unknown> = Promise.resolve();

  /**
   * Create a new invoice
   */
  createInvoice(input: CreateInvoiceInput): Promise<any> {
    const result = this.createQueue.then(() => this.createInvoiceUnlocked(input));
    this.createQueue = result.catch(() => undefined);
    return result;
  }

  /**
   * True when a pending invoice (any seller) already uses this exact memo.
   * Paid, expired and cancelled invoices do not hold their memo.
   */
  private async isMemoInUse(memo: string): Promise<boolean> {
    const storage = await getStorage();
    const pending = await storage.getAllInvoices({ status: 'PENDING' });
    return pending.some((inv: any) => inv.memo === memo);
  }

  private async generateFreeMemo(): Promise<string> {
    for (let attempt = 0; attempt < MAX_MEMO_GENERATION_ATTEMPTS; attempt++) {
      const candidate = generateInvoiceMemo();
      if (!(await this.isMemoInUse(candidate))) {
        return candidate;
      }
    }
    throw new MemoError(
      'Could not generate a unique memo. Please try again.',
      'MEMO_GENERATION_FAILED',
      503,
    );
  }

  private async createInvoiceUnlocked(input: CreateInvoiceInput): Promise<any> {
    // The seller public key now comes from the caller (the frontend).
    if (!input.sellerPublicKey) {
      throw new Error('Seller public key is required');
    }

    let memo: string;

    if (input.memo) {
      const memoValidation = validateMemoByteLength(input.memo);
      if (!memoValidation.valid) {
        throw new Error(memoValidation.error);
      }
      if (await this.isMemoInUse(input.memo)) {
        throw new MemoError(
          'This memo is already used by a pending invoice.',
          'MEMO_IN_USE',
          409,
        );
      }
      memo = input.memo;
    } else {
      memo = await this.generateFreeMemo();
    }

    const expiresAt = input.expiresAt
      ? new Date(input.expiresAt)
      : new Date();
    if (!input.expiresAt) {
      expiresAt.setDate(expiresAt.getDate() + (input.expiresInDays || 7));
    }

    const storage = await getStorage();
    const sellerMuxedAddress = StrKey.isValidMed25519PublicKey(input.sellerPublicKey)
      ? input.sellerPublicKey
      : undefined;
    const assetCode = normalizeAssetCode(input.assetCode);
    const invoice = await storage.createInvoice({
      sellerPublicKey: sellerMuxedAddress
        ? extractBaseAddress(sellerMuxedAddress)
        : input.sellerPublicKey,
      sellerMuxedAddress,
      sellerName: input.sellerName,
      sellerEmail: input.sellerEmail,
      amount: input.amount,
      lineItems: input.lineItems,
      assetCode,
      // Native XLM has no issuer; never persist one even if a caller sends it.
      assetIssuer: assetCode === NATIVE_ASSET_CODE ? undefined : input.assetIssuer,
      memo,
      description: input.description,
      customerName: input.customerName,
      customerEmail: input.customerEmail,
      expiresAt,
    });

    console.log('✅ Invoice created:', invoice.id);
    return invoice;
  }

  /**
   * Get invoice by ID
   */
  async getInvoiceById(id: string): Promise<any | null> {
    const storage = await getStorage();
    return storage.getInvoiceById(id);
  }

  /**
   * Get invoice by memo
   */
  async getInvoiceByMemo(memo: string): Promise<any | null> {
    const storage = await getStorage();
    return storage.getInvoiceByMemo(memo);
  }

  /**
   * Get the invoice that already stored this transaction hash, if any
   */
  async getInvoiceByTxHash(txHash: string): Promise<any | null> {
    const storage = await getStorage();
    return (await storage.getInvoiceByTxHash(txHash)) ?? null;
  }

  /** Create a fresh, unpaid copy owned by the requesting seller. */
  async duplicateInvoice(
    invoiceId: string,
    sellerPublicKey: string,
    copyCustomerEmail = false,
  ): Promise<any> {
    const storage = await getStorage();
    const source = await storage.getInvoiceById(invoiceId);
    if (!source || source.sellerPublicKey !== sellerPublicKey) {
      throw Object.assign(new Error('Invoice not found'), { code: 'NOT_FOUND', status: 404 });
    }

    return this.createInvoice({
      sellerPublicKey,
      sellerName: source.sellerName,
      amount: source.amount,
      assetCode: source.assetCode,
      assetIssuer: source.assetIssuer,
      description: source.description,
      lineItems: source.lineItems,
      customerName: source.customerName,
      customerEmail: copyCustomerEmail ? source.customerEmail : undefined,
      expiresInDays: 7,
    });
  }

  /**
   * Update invoice status to PAID
   */
  async markAsPaid(
    invoiceId: string,
    txHash: string,
    payerPublicKey: string,
    ledgerSeq?: number,
    paidAt?: Date
  ): Promise<any> {
    const storage = await getStorage();
    const existingInvoice = await storage.getInvoiceById(invoiceId);
    if (!existingInvoice) {
      throw new Error('Invoice not found');
    }

    if (existingInvoice.status === 'PAID') {
      return existingInvoice;
    }

    if (ledgerSeq === undefined || ledgerSeq === null || !Number.isFinite(ledgerSeq)) {
      throw new Error('Ledger sequence is required to mark invoice as paid');
    }

    const invoice = await storage.markAsPaid(invoiceId, txHash, payerPublicKey, {
      ledger: ledgerSeq,
      paidAt,
    });

    if (!invoice) {
      throw new Error('Invoice not found');
    }

    console.log('✅ Invoice marked as paid:', invoiceId);

    queueInvoicePaidWebhook(invoice);

    return invoice;
  }

  async recordPayment(
    invoiceId: string,
    payment: { txHash: string; amount: string; payerPublicKey: string; ledger: number; paidAt: Date },
    receivedAmount: string,
    paid: boolean,
  ): Promise<any> {
    const storage = await getStorage();
    const existing = await storage.getInvoiceById(invoiceId);
    if (!existing) throw new Error('Invoice not found');
    const invoice = await storage.recordPayment(invoiceId, payment, receivedAmount, paid);
    if (!invoice) throw new Error('Invoice not found');
    if (paid && existing.status !== 'PAID') {
      queueInvoicePaidWebhook(invoice);
    }
    return invoice;
  }

  async markAsRefunded(invoiceId: string, refundTxHash: string, ledger?: number, refundedAt?: Date): Promise<any> {
    const storage = await getStorage();
    const invoice = await storage.getInvoiceById(invoiceId);
    if (!invoice || invoice.status !== 'PAID') {
      throw Object.assign(new Error('Only a paid invoice can be refunded'), { code: 'INVOICE_NOT_PAID', status: 400 });
    }
    const updated = await storage.markAsRefunded(invoiceId, refundTxHash, { ledger, refundedAt });
    if (!updated) throw Object.assign(new Error('Invoice not found'), { code: 'NOT_FOUND', status: 404 });
    return updated;
  }

  /**
   * Get all invoices for a seller with cursor-based pagination.
   * Search runs inside the seller-scoped list and before the page is cut, so a
   * match on any invoice is returned even when it is not on the current page.
   */
  async getInvoicesBySeller(
    sellerPublicKey: string,
    status?: string,
    limit: number = DEFAULT_PAGE_LIMIT,
    cursor?: string,
    filters: {
      assetCode?: string;
      createdFrom?: Date;
      createdTo?: Date;
    } = {},
    search?: string
  ): Promise<{ invoices: any[]; nextCursor?: string; limit: number }> {
    const pageLimit = Number.isFinite(limit)
      ? Math.min(Math.max(Math.floor(limit), 1), MAX_PAGE_LIMIT)
      : DEFAULT_PAGE_LIMIT;

    const storage = await getStorage();
    let invoices = await storage.getAllInvoices(status ? { status } : undefined);

    invoices = invoices.filter(
      (invoice) => invoice.sellerPublicKey === sellerPublicKey
    );
    if (status) {
      invoices = invoices.filter((invoice) => invoice.status === status);
    }
    if (filters.assetCode) {
      invoices = invoices.filter(
        (invoice) => invoice.assetCode === filters.assetCode
      );
    }
    if (filters.createdFrom) {
      invoices = invoices.filter(
        (invoice) => invoice.createdAt >= filters.createdFrom!
      );
    }
    if (filters.createdTo) {
      invoices = invoices.filter(
        (invoice) => invoice.createdAt <= filters.createdTo!
      );
    }

    if (search) {
      const query = search.toLowerCase();
      invoices = invoices.filter((inv) => {
        const matchesInvoiceNumber = String(inv.id).toLowerCase().includes(query);
        // A memo is an exact reference, not free text: a substring must not
        // surface unrelated invoices that merely share a few characters.
        const matchesMemo = String(inv.memo).toLowerCase() === query;
        const matchesCustomerName = Boolean(
          inv.customerName && String(inv.customerName).toLowerCase().includes(query)
        );
        const matchesSellerName = Boolean(
          (inv as any).sellerName && String((inv as any).sellerName).toLowerCase().includes(query)
        );
        return matchesInvoiceNumber || matchesMemo || matchesCustomerName || matchesSellerName;
      });
    }

    // Sort by createdAt descending for consistent pagination
    invoices.sort((a: any, b: any) => (b.createdAt || 0) - (a.createdAt || 0));

    let startIndex = 0;
    if (cursor) {
      const cursorIndex = invoices.findIndex(
        (inv) => inv.id === cursor
      );
      // A cursor that does not belong to this seller-scoped list cannot be
      // honoured; silently starting over would hide the mistake from callers.
      if (cursorIndex === -1) {
        throw Object.assign(new Error('Unknown cursor'), {
          status: 400,
          code: 'INVALID_CURSOR',
        });
      }
      startIndex = cursorIndex + 1;
    }

    const page = invoices.slice(startIndex, startIndex + pageLimit);
    const hasMore = startIndex + page.length < invoices.length;

    let nextCursor;
    if (hasMore && page.length > 0) {
      nextCursor = page[page.length - 1].id;
    }

    return { invoices: page, nextCursor, limit: pageLimit };
  }

  getPendingInvoices(): any[] {
    return memoryStorage.getAllInvoices({ status: 'PENDING' });
  }

  /**
   * Cancel an invoice
   */
  async cancelInvoice(invoiceId: string, sellerPublicKey: string): Promise<any> {
    const storage = await getStorage();
    const invoice = await storage.getInvoiceById(invoiceId);

    if (!invoice) {
      throw Object.assign(new Error('Invoice not found'), {
        code: 'NOT_FOUND',
        status: 404,
      });
    }

    if (invoice.sellerPublicKey !== sellerPublicKey) {
      throw Object.assign(new Error('Only the owning seller can void this invoice'), {
        code: 'NOT_OWNER',
        status: 403,
      });
    }

    if (invoice.status === 'CANCELLED') return invoice;

    if (invoice.status !== 'PENDING') {
      throw Object.assign(new Error('Only a pending invoice can be voided'), {
        code: 'NOT_VOIDABLE',
        status: 400,
      });
    }

    return storage.updateInvoice(invoiceId, { status: 'CANCELLED' });
  }

  /** Mark a pending invoice as uncollectible for its owning seller. */
  async markUncollectible(invoiceId: string, sellerPublicKey: string): Promise<any> {
    const storage = await getStorage();
    const invoice = await storage.getInvoiceById(invoiceId);

    if (!invoice || invoice.sellerPublicKey !== sellerPublicKey) {
      throw Object.assign(new Error('Invoice not found'), { code: 'NOT_FOUND', status: 404 });
    }

    if (invoice.status === 'UNCOLLECTIBLE') return invoice;
    if (invoice.status !== 'PENDING') {
      throw Object.assign(new Error('Only pending invoices can be marked uncollectible'), {
        code: 'NOT_PENDING',
        status: 400,
      });
    }

    return storage.updateInvoice(invoiceId, { status: 'UNCOLLECTIBLE' });
  }

  /**
   * Push expiresAt later exactly once for the owning seller.
   * Memo, amount, and asset are left untouched.
   */
  async extendExpiry(
    invoiceId: string,
    sellerPublicKey: string,
    newExpiresAt: Date | string,
  ): Promise<any> {
    const storage = await getStorage();
    const invoice = await storage.getInvoiceById(invoiceId);

    if (!invoice) {
      throw Object.assign(new Error('Invoice not found'), { code: 'NOT_FOUND', status: 404 });
    }

    const decision = assertCanExtendExpiry(invoice, sellerPublicKey, newExpiresAt);
    if (!decision.ok) {
      throw Object.assign(new Error(decision.error), {
        code: decision.code,
        status: 400,
      });
    }

    const updates: Record<string, unknown> = {
      expiresAt: decision.newExpiresAt,
      originalExpiresAt: decision.originalExpiresAt,
      expiryExtended: true,
    };

    // Extending an expired unpaid invoice revives it; voided stays rejected above.
    if (decision.reviveToPending) {
      updates.status = 'PENDING';
    }

    const updated = await storage.updateInvoice(invoiceId, updates);
    console.log('✅ Invoice expiry extended:', invoiceId);
    return updated;
  }

  /**
   * The active backend, narrowed to the append-only history methods.
   */
  private async historyStore(): Promise<
    InvoiceStore & Required<Pick<InvoiceStore, 'appendStatusEvent' | 'getStatusHistory'>>
  > {
    const storage = await getStorage();
    if (!storage.appendStatusEvent || !storage.getStatusHistory) {
      throw new Error('Status history is not supported by this storage backend');
    }
    return storage as InvoiceStore &
      Required<Pick<InvoiceStore, 'appendStatusEvent' | 'getStatusHistory'>>;
  }

  /**
   * Append a lifecycle event to an invoice's audit trail.
   */
  async recordStatusEvent(
    invoiceId: string,
    status: StatusEventStatus,
    txHash?: string,
  ): Promise<StatusEvent[]> {
    const storage = await getStorage();
    if (!(await storage.getInvoiceById(invoiceId))) {
      throw new Error('Invoice not found');
    }
    const history = await this.historyStore();
    await history.appendStatusEvent(invoiceId, status, txHash);
    return history.getStatusHistory(invoiceId);
  }

  /**
   * Status history for the owning seller, oldest first. The rows contain only
   * status / time / optional transaction hash — never customer contact data.
   */
  async getStatusHistory(invoiceId: string): Promise<StatusEvent[]> {
    const storage = await getStorage();
    if (!(await storage.getInvoiceById(invoiceId))) {
      throw new Error('Invoice not found');
    }
    const history = await this.historyStore();
    return history.getStatusHistory(invoiceId);
  }

  /** Extend the settlement window and record the EXTENDED transition. */
  async extendInvoice(invoiceId: string, days: number): Promise<any> {
    const storage = await getStorage();
    const invoice = await storage.getInvoiceById(invoiceId);
    if (!invoice || invoice.status !== 'PENDING') {
      throw new Error('Invoice not found or not pending');
    }

    const expiresAt = new Date(invoice.expiresAt);
    expiresAt.setDate(expiresAt.getDate() + days);
    const updated = await storage.updateInvoice(invoiceId, { expiresAt });

    const history = await this.historyStore();
    await history.appendStatusEvent(invoiceId, 'EXTENDED');
    return updated;
  }

  /** Record a partial payment without moving the invoice to PAID. */
  async recordPartialPayment(invoiceId: string, txHash?: string): Promise<any> {
    const storage = await getStorage();
    const invoice = await storage.getInvoiceById(invoiceId);
    if (!invoice || invoice.status !== 'PENDING') {
      throw new Error('Invoice not found or not pending');
    }

    const history = await this.historyStore();
    await history.appendStatusEvent(invoiceId, 'PARTIALLY_PAID', txHash);
    return invoice;
  }

  /** Record a refund of a previously paid invoice. */
  async recordRefund(invoiceId: string, txHash?: string): Promise<any> {
    const storage = await getStorage();
    const invoice = await storage.getInvoiceById(invoiceId);
    if (!invoice || invoice.status !== 'PAID') {
      throw new Error('Invoice not found or not paid');
    }

    const history = await this.historyStore();
    await history.appendStatusEvent(invoiceId, 'REFUNDED', txHash);
    return invoice;
  }

  /**
   * Record the single on-chain anchor for a paid invoice.
   *
   * The canonical digest is recomputed from the stored invoice and compared
   * before anything is written — the backend never signs and never accepts a
   * digest that would not satisfy the contract.
   */
  async anchorProof(invoiceId: string, digest: string, txHash: string): Promise<any> {
    const storage = await getStorage();
    const invoice = await storage.getInvoiceById(invoiceId);
    if (!invoice) {
      throw new AnchorError(AnchorErrorCode.INVOICE_NOT_FOUND, 'Invoice not found');
    }
    if (invoice.status !== 'PAID') {
      throw new AnchorError(AnchorErrorCode.INVOICE_NOT_PAID, 'Only a paid invoice can be anchored');
    }
    if (invoice.anchoringTxHash) {
      throw new AnchorError(AnchorErrorCode.ALREADY_ANCHORED, 'Invoice is already anchored');
    }
    if (!canonicalDigestMatches(invoice, digest)) {
      throw new AnchorError(AnchorErrorCode.DIGEST_MISMATCH, 'Digest does not match the invoice');
    }
    if (!/^[0-9a-fA-F]{64}$/.test(txHash)) {
      throw new AnchorError(AnchorErrorCode.INVALID_TX_HASH, 'Invalid anchoring transaction hash');
    }

    const updated = await storage.updateInvoice(invoiceId, { anchoringTxHash: txHash });
    if (!updated) {
      throw new AnchorError(AnchorErrorCode.INVOICE_NOT_FOUND, 'Invoice not found');
    }
    return updated;
  }

  /**
   * Import invoices from a JSON backup for the connected wallet.
   *
   * - Rows whose sellerPublicKey does not match the connected wallet are rejected
   *   and never rewritten to the connected wallet; matching rows in the same file
   *   are still imported.
   * - Already-paid (or refunded/closed) invoices are skipped so their paid status
   *   and payment hash remain intact.
   * - Existing pending invoices owned by the connected wallet can be updated from
   *   a backup of that same pending invoice.
   */
  importInvoices(connectedWallet: string, rows: BackupInvoiceRow[]): ImportInvoicesResult {
    const walletCheck = stellarPublicKeySchema.safeParse(connectedWallet);
    if (!walletCheck.success) {
      throw Object.assign(new Error('Invalid connected wallet public key'), { status: 400 });
    }
    if (!Array.isArray(rows)) {
      throw Object.assign(new Error('Invalid invoice backup'), { status: 400 });
    }
    if (rows.length === 0) {
      return { imported: 0, skipped: 0, skippedIds: [], rejected: 0, rejectedIds: [] };
    }

    const seenIds = new Set<string>();
    const memos = new Set<string>();
    const hashes = new Set<string>();
    const skippedIds: string[] = [];
    const rejectedIds: string[] = [];
    const rowsToWrite: Invoice[] = [];

    for (const row of rows) {
      if (seenIds.has(row.id)) {
        throw Object.assign(new Error('Backup contains duplicate invoice IDs'), { status: 400 });
      }
      seenIds.add(row.id);

      // Reject rows belonging to another wallet without rewriting them.
      if (row.sellerPublicKey !== walletCheck.data) {
        rejectedIds.push(row.id);
        continue;
      }

      const existing = memoryStorage.getInvoiceById(row.id);
      if (existing) {
        // Never overwrite another seller's invoice or turn a paid/finalized invoice back into pending.
        if (existing.sellerPublicKey !== walletCheck.data || existing.status !== 'PENDING') {
          skippedIds.push(row.id);
          continue;
        }

        const memoHolder = memoryStorage.getInvoiceByMemo(row.memo);
        if (memos.has(row.memo) || (memoHolder && memoHolder.id !== row.id)) {
          throw Object.assign(new Error('Backup contains a memo already in use'), { status: 400 });
        }
        memos.add(row.memo);

        if (row.paymentTxHash) {
          const hashHolder = memoryStorage.getInvoiceByTxHash(row.paymentTxHash);
          if (hashes.has(row.paymentTxHash) || (hashHolder && hashHolder.id !== row.id)) {
            throw Object.assign(new Error('Backup contains a payment hash already in use'), { status: 400 });
          }
          hashes.add(row.paymentTxHash);
        }

        const assetCode = normalizeAssetCode(row.assetCode);
        const expiresAt = new Date(row.expiresAt);
        if (row.status === 'PAID' && !row.paymentTxHash) {
          throw Object.assign(new Error('Paid invoices require a paymentTxHash'), { status: 400 });
        }
        const nextStatus: InvoiceStatus = row.status === 'PAID' ? 'PAID' : 'PENDING';

        rowsToWrite.push({
          ...existing,
          sellerPublicKey: walletCheck.data,
          sellerName: row.sellerName ?? existing.sellerName,
          sellerMuxedAddress: row.sellerMuxedAddress ?? existing.sellerMuxedAddress,
          amount: row.amount,
          lineItems: row.lineItems ? row.lineItems.map((item) => ({ ...item })) : existing.lineItems,
          assetCode,
          assetIssuer: assetCode === NATIVE_ASSET_CODE ? undefined : row.assetIssuer,
          memo: row.memo,
          description: row.description,
          customerName: row.customerName,
          customerEmail: row.customerEmail,
          status: nextStatus,
          paymentTxHash: nextStatus === 'PAID' ? row.paymentTxHash : existing.paymentTxHash,
          payerPublicKey: nextStatus === 'PAID' ? row.payerPublicKey : existing.payerPublicKey,
          ledger: nextStatus === 'PAID' ? row.ledger : existing.ledger,
          paidAt: nextStatus === 'PAID' && row.paidAt ? new Date(row.paidAt) : existing.paidAt,
          expiresAt,
          originalExpiresAt: row.originalExpiresAt ? new Date(row.originalExpiresAt) : existing.originalExpiresAt,
          expiryExtended: row.expiryExtended ?? existing.expiryExtended,
        });
        continue;
      }

      if (memos.has(row.memo) || memoryStorage.getInvoiceByMemo(row.memo)) {
        throw Object.assign(new Error('Backup contains a memo already in use'), { status: 400 });
      }
      memos.add(row.memo);

      if (row.paymentTxHash) {
        if (hashes.has(row.paymentTxHash) || memoryStorage.getInvoiceByTxHash(row.paymentTxHash)) {
          throw Object.assign(new Error('Backup contains a payment hash already in use'), { status: 400 });
        }
        hashes.add(row.paymentTxHash);
      }

      const status: InvoiceStatus = row.status ?? 'PENDING';
      if (status === 'PAID' && !row.paymentTxHash) {
        throw Object.assign(new Error('Paid invoices require a paymentTxHash'), { status: 400 });
      }

      const assetCode = normalizeAssetCode(row.assetCode);
      const expiresAt = new Date(row.expiresAt);
      rowsToWrite.push({
        id: row.id,
        sellerPublicKey: walletCheck.data,
        sellerName: row.sellerName,
        sellerMuxedAddress: row.sellerMuxedAddress,
        amount: row.amount,
        lineItems: row.lineItems ? row.lineItems.map((item) => ({ ...item })) : undefined,
        assetCode,
        assetIssuer: assetCode === NATIVE_ASSET_CODE ? undefined : row.assetIssuer,
        memo: row.memo,
        description: row.description,
        customerName: row.customerName,
        customerEmail: row.customerEmail,
        status,
        paymentTxHash: row.paymentTxHash,
        payerPublicKey: row.payerPublicKey,
        ledger: row.ledger,
        refundTxHash: row.refundTxHash,
        refundedAt: row.refundedAt ? new Date(row.refundedAt) : undefined,
        refundLedger: row.refundLedger,
        anchoringTxHash: row.anchoringTxHash,
        createdAt: new Date(row.createdAt),
        paidAt: row.paidAt ? new Date(row.paidAt) : undefined,
        expiresAt,
        originalExpiresAt: row.originalExpiresAt ? new Date(row.originalExpiresAt) : expiresAt,
        expiryExtended: row.expiryExtended ?? false,
        payments: row.payments?.map((payment) => ({
          ...payment,
          paidAt: new Date(payment.paidAt),
        })) ?? [],
        receivedAmount: row.receivedAmount ?? '0',
      });
    }

    if (rowsToWrite.length > 0) {
      memoryStorage.importInvoices(rowsToWrite);
    }

    return {
      imported: rowsToWrite.length,
      skipped: skippedIds.length,
      skippedIds,
      rejected: rejectedIds.length,
      rejectedIds,
    };
  }

  /**
   * Mark expired invoices
   */
  async markExpiredInvoices(): Promise<number> {
    const storage = await getStorage();
    return storage.markExpiredInvoices();
  }

  /**
   * Get invoice statistics
   */
  async getInvoiceStats(sellerPublicKey: string): Promise<any> {
    const storage = await getStorage();
    return [await storage.getStats(sellerPublicKey)];
  }
}

export default new InvoiceMemoryService();
