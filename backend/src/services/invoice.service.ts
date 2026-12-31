// Invoice service with in-memory storage
import { invalidateProofPdf } from '../pdf/proof-cache';
import {
  MAX_MEMO_GENERATION_ATTEMPTS,
  MemoError,
  generateInvoiceMemo,
  validateMemoByteLength,
} from '../utils/memo';
import { CreateInvoiceInput } from '../utils/validation';
import { assertCanExtendExpiry, isInvoiceExpired } from '../utils/invoice-expiry';
import { getStorage } from '../storage/storage-factory';
import type { InvoiceStore } from '../storage/storage-factory';
import type { Invoice, InvoiceRefund, UnmatchedPayment } from '../storage/memory-storage';
import type { StatusEvent, StatusEventStatus } from '../storage/memory-storage';
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '../utils/parse-pagination';
import { normalizeAssetCode, NATIVE_ASSET_CODE } from '../utils/asset-helpers';
import { extractBaseAddress, StrKey } from '@stellar/stellar-sdk';
import { AnchorError, AnchorErrorCode, canonicalDigestMatches, getAnchorContractId } from '../utils/canonical-proof';
import { buildAnchorLedgerKeyXdr } from './ttl-keeper.service';
import { configuredInvoiceKey } from '../utils/invoice-key';
import { STELLAR_NETWORK } from '../config/stellar';
import { readSellerProfile } from '../storage/seller-profile-storage';
import { enqueueWebhookEvent, prepareWebhookDeliveries, queueInvoicePaidWebhook } from './webhook.service';
import logger, { errorFields } from '../utils/log';
import { recordSettlement } from '../utils/metrics';
import { getEmailOutbox } from '../email';

export interface BatchRowError { index: number; fields: Record<string, string[]> }
export class BatchInvoiceError extends Error {
  constructor(message: string, public readonly code: string, public readonly status: number, public readonly rowErrors: BatchRowError[]) {
    super(message);
    this.name = 'BatchInvoiceError';
  }
}

/**
 * Tell the email outbox about a lifecycle change without ever letting email
 * delay or fail the change itself.
 */
function emailHook(name: string, run: () => Promise<void>): void {
  void Promise.resolve()
    .then(run)
    .catch((error) => logger.error(`Email outbox ${name} hook failed`, errorFields(error)));
}

export class InvoiceService {
  constructor(private readonly storageProvider: () => Promise<InvoiceStore> = getStorage) {}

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

  createInvoiceBatch(inputs: CreateInvoiceInput[]): Promise<any[]> {
    const result = this.createQueue.then(async () => {
      const storage = await this.storageProvider();
      const reserved = new Set((await storage.getAllInvoices({ status: 'PENDING' })).map((invoice: any) => invoice.memo));
      const claimed = new Set<string>();
      const memos: string[] = [];
      const rowErrors: BatchRowError[] = [];
      inputs.forEach((input, index) => {
        if (!input.sellerPublicKey) {
          rowErrors.push({ index, fields: { sellerPublicKey: ['Seller public key is required'] } });
          memos.push('');
          return;
        }
        if (input.memo) {
          const valid = validateMemoByteLength(input.memo);
          if (!valid.valid) rowErrors.push({ index, fields: { memo: [valid.error ?? 'Invalid memo'] } });
          else if (claimed.has(input.memo) || reserved.has(input.memo)) rowErrors.push({ index, fields: { memo: [claimed.has(input.memo) ? 'This memo is used by another row in this batch.' : 'This memo is already used by a pending invoice.'] } });
          claimed.add(input.memo);
          memos.push(input.memo);
        } else {
          let memo = '';
          for (let attempt = 0; attempt < MAX_MEMO_GENERATION_ATTEMPTS; attempt++) {
            const candidate = generateInvoiceMemo();
            if (!reserved.has(candidate) && !claimed.has(candidate)) { memo = candidate; break; }
          }
          if (!memo) throw new MemoError('Could not generate a unique memo. Please try again.', 'MEMO_GENERATION_FAILED', 503);
          claimed.add(memo); memos.push(memo);
        }
      });
      if (rowErrors.length) throw new BatchInvoiceError('Batch contains memo collisions; no invoices were created.', 'MEMO_IN_USE', 409, rowErrors);
      if (!storage.createInvoicesBatch) throw new BatchInvoiceError('This storage backend does not support atomic batch creation.', 'BATCH_NOT_SUPPORTED', 501, []);
      const records = inputs.map((input, index) => this.buildInvoiceRecord(input, memos[index]));
      const invoices = await storage.createInvoicesBatch(records);
      for (const invoice of invoices) void enqueueWebhookEvent('invoice.created', invoice);
      return invoices;
    });
    this.createQueue = result.catch(() => undefined);
    return result;
  }
  createInvoicesBatch(inputs: CreateInvoiceInput[]): Promise<any[]> { return this.createInvoiceBatch(inputs); }

  listUnmatchedPayments(seller: string, limit = 50, offset = 0, invoiceId?: string): Promise<UnmatchedPayment[]> {
    return Promise.resolve(this.storageProvider()).then(async (storage) => storage.listUnmatchedPayments?.(seller, limit, offset, invoiceId) ?? []);
  }
  async recordUnmatchedPayment(data: Omit<UnmatchedPayment, 'id' | 'status' | 'createdAt'>): Promise<UnmatchedPayment> {
    const storage = await this.storageProvider();
    if (!storage.recordUnmatchedPayment) throw new Error('Unmatched payment storage is unavailable');
    return storage.recordUnmatchedPayment(data);
  }
  countUnmatchedPayments(seller: string, invoiceId?: string): Promise<{ total: number; open: number }> {
    return Promise.resolve(this.storageProvider()).then(async (storage) => storage.countUnmatchedPayments?.(seller, invoiceId) ?? { total: 0, open: 0 });
  }
  getUnmatchedPayment(id: string, seller: string): Promise<UnmatchedPayment | undefined> {
    return Promise.resolve(this.storageProvider()).then(async (storage) => storage.getUnmatchedPayment?.(id, seller));
  }
  resolveUnmatchedPayment(id: string, seller: string, resolution: { status: 'refunded' | 'dismissed' | 'applied'; note?: string; refundTxHash?: string }): Promise<UnmatchedPayment | undefined> {
    return Promise.resolve(this.storageProvider()).then(async (storage) => storage.resolveUnmatchedPayment?.(id, seller, resolution));
  }
  async applyUnmatchedPayment(id: string, seller: string): Promise<{ invoice: any; unmatchedPayment: UnmatchedPayment } | undefined> {
    const storage = await this.storageProvider();
    const result = await storage.applyUnmatchedPayment?.(id, seller);
    if (result) {
      recordSettlement();
      queueInvoicePaidWebhook(result.invoice);
      emailHook('paid', () => getEmailOutbox().onInvoicePaid(result.invoice));
    }
    return result;
  }

  /**
   * True when a pending invoice (any seller) already uses this exact memo.
   * Paid, expired and cancelled invoices do not hold their memo.
   */
  private async isMemoInUse(memo: string): Promise<boolean> {
    const storage = await this.storageProvider();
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

    const storage = await this.storageProvider();
    let invoice = await storage.createInvoice(this.buildInvoiceRecord(input, memo));
    if (input.settlement === 'escrow') {
      invoice = (await storage.updateInvoice(invoice.id, {
        escrowInvoiceKey: configuredInvoiceKey(invoice.id),
      })) ?? invoice;
    }

    logger.info('Invoice created', { invoiceId: invoice.id });
    void enqueueWebhookEvent('invoice.created', invoice);
    return invoice;
  }

  /** Storage record for one validated input with its final memo. */
  private buildInvoiceRecord(input: CreateInvoiceInput, memo: string): Record<string, unknown> {
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : new Date();
    if (!input.expiresAt) {
      expiresAt.setDate(expiresAt.getDate() + (input.expiresInDays || 7));
    }
    const sellerMuxedAddress = StrKey.isValidMed25519PublicKey(input.sellerPublicKey)
      ? input.sellerPublicKey
      : undefined;
    const assetCode = normalizeAssetCode(input.assetCode);
    return {
      sellerPublicKey: sellerMuxedAddress
        ? extractBaseAddress(sellerMuxedAddress)
        : input.sellerPublicKey,
      settlement: input.settlement,
      escrowContractId: input.escrowContractId,
      tokenContractAddress: input.tokenContractAddress,
      escrowInvoiceKey: input.settlement === 'escrow' ? undefined : input.escrowInvoiceKey,
      holdSecs: input.holdSecs,
      escrowCreateTxHash: undefined,
      sellerMuxedAddress,
      sellerName: input.sellerName,
      sellerEmail: input.sellerEmail,
      amount: input.amount,
      lineItems: input.lineItems,
      assetCode,
      assetIssuer: assetCode === NATIVE_ASSET_CODE ? undefined : input.assetIssuer,
      sponsorshipEnabled: assetCode !== NATIVE_ASSET_CODE && input.sponsorshipEnabled === true,
      ...(input.feeSponsorshipEnabled === true ? { feeSponsorshipEnabled: true } : {}),
      memo,
      description: input.description,
      customerName: input.customerName,
      customerEmail: input.customerEmail,
      expiresAt,
      ...(input.payees && input.payees.length > 0 ? { payees: input.payees } : {}),
    };
  }

  /**
   * Get invoice by ID
   */
  async getInvoiceById(id: string): Promise<any | null> {
    const storage = await this.storageProvider();
    return storage.getInvoiceById(id);
  }

  /**
   * Get invoice by memo
   */
  async getInvoiceByMemo(memo: string): Promise<any | null> {
    const storage = await this.storageProvider();
    return storage.getInvoiceByMemo(memo);
  }

  /**
   * Restore validated backup rows through the active store, so an import
   * lands in Postgres when Postgres is the store (issue #1212).
   */
  async importInvoices(invoices: Invoice[]): Promise<void> {
    const storage = await this.storageProvider();
    await storage.importInvoices(invoices);
  }

  /**
   * Get the invoice that already stored this transaction hash, if any
   */
  async getInvoiceByTxHash(txHash: string): Promise<any | null> {
    const storage = await this.storageProvider();
    return (await storage.getInvoiceByTxHash(txHash)) ?? null;
  }

  /** Create a fresh, unpaid copy owned by the requesting seller. */
  async duplicateInvoice(
    invoiceId: string,
    sellerPublicKey: string,
    copyCustomerEmail = false,
  ): Promise<any> {
    const storage = await this.storageProvider();
    const source = await storage.getInvoiceById(invoiceId);
    if (!source || source.sellerPublicKey !== sellerPublicKey) {
      throw Object.assign(new Error('Invoice not found'), { code: 'NOT_FOUND', status: 404 });
    }

    const profile = await readSellerProfile(STELLAR_NETWORK, sellerPublicKey);
    return this.createInvoice({
      sellerPublicKey,
      sellerName: source.sellerName,
      amount: source.amount,
      settlement: 'classic',
      assetCode: source.assetCode,
      assetIssuer: source.assetIssuer,
      description: source.description,
      lineItems: source.lineItems,
      customerName: source.customerName,
      customerEmail: copyCustomerEmail ? source.customerEmail : undefined,
      expiresInDays: profile?.defaultExpiryDays ?? 7,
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
    const storage = await this.storageProvider();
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

    const projected = {
      ...existingInvoice,
      status: 'PAID',
      paymentTxHash: txHash,
      payerPublicKey,
      paidAt: paidAt ?? new Date(),
      ledger: ledgerSeq,
    };
    const outboxEvents = await prepareWebhookDeliveries('invoice.paid', projected);
    const invoice = await storage.markAsPaid(invoiceId, txHash, payerPublicKey, {
      ledger: ledgerSeq,
      paidAt,
    }, outboxEvents);

    if (!invoice) {
      throw new Error('Invoice not found');
    }

    logger.info('Invoice marked as paid', { invoiceId });
    // Source (monitor / verify / simulate) comes from the async scope.
    recordSettlement();

    emailHook('paid', () => getEmailOutbox().onInvoicePaid(invoice));

    return invoice;
  }

  async recordPayment(
    invoiceId: string,
    payment: { txHash: string; amount: string; payerPublicKey: string; ledger: number; paidAt: Date },
    receivedAmount: string,
    paid: boolean,
  ): Promise<any> {
    const storage = await this.storageProvider();
    const existing = await storage.getInvoiceById(invoiceId);
    if (!existing) throw new Error('Invoice not found');
    const eventType = paid && existing.status !== 'PAID'
      ? 'invoice.paid' as const
      : !paid && existing.status !== 'PAID'
        ? 'invoice.partially_paid' as const
        : null;
    const projected = {
      ...existing,
      status: paid ? 'PAID' : existing.status,
      payments: [...(existing.payments ?? []), payment],
      receivedAmount,
      ...(paid ? { paymentTxHash: payment.txHash, payerPublicKey: payment.payerPublicKey, ledger: payment.ledger, paidAt: payment.paidAt } : {}),
    };
    const outboxEvents = eventType ? await prepareWebhookDeliveries(eventType, projected) : [];
    const invoice = await storage.recordPayment(invoiceId, payment, receivedAmount, paid, outboxEvents);
    if (!invoice) throw new Error('Invoice not found');
    if (paid && existing.status !== 'PAID') {
      recordSettlement();
      emailHook('paid', () => getEmailOutbox().onInvoicePaid(invoice));
    }
    return invoice;
  }

  async getAnchoredInvoices(): Promise<any[]> {
    const storage = await this.storageProvider();
    const invoices = await storage.getAllInvoices();
    return invoices.filter((invoice) => Boolean(invoice.anchoringTxHash));
  }

  async updateAnchorTtl(
    invoiceId: string,
    ttl: {
      anchorLedgerKey?: string;
      anchorLiveUntilLedger?: number;
      anchorExpiresAt?: Date;
    },
  ): Promise<any> {
    const storage = await this.storageProvider();
    return storage.updateInvoice(invoiceId, ttl);
  }

  async recordClaimable(
    invoiceId: string,
    paymentTxHash: string,
    balanceId: string,
    payerPublicKey: string,
    ledger: number,
    reclaimAt: Date,
    createdAt: Date,
  ): Promise<any> {
    const storage = await this.storageProvider();
    const invoice = await storage.recordClaimable(invoiceId, paymentTxHash, balanceId, payerPublicKey, ledger, reclaimAt, createdAt);
    if (!invoice) throw Object.assign(new Error('Invoice is not waiting for a claimable payment'), { code: 'CLAIMABLE_CONFLICT', status: 409 });
    invalidateProofPdf(invoiceId);
    return invoice;
  }

  async markClaimed(invoiceId: string, balanceId: string, claimTxHash: string, ledger: number, claimedAt: Date): Promise<any> {
    const storage = await this.storageProvider();
    const invoice = await storage.markClaimed(invoiceId, balanceId, claimTxHash, ledger, claimedAt);
    if (!invoice) throw Object.assign(new Error('Claimable balance is no longer available for this invoice'), { code: 'CLAIMABLE_CONFLICT', status: 409 });
    invalidateProofPdf(invoiceId);
    return invoice;
  }

  async markClaimableReclaimed(invoiceId: string, balanceId: string, claimTxHash: string, reclaimedAt: Date): Promise<any> {
    const storage = await this.storageProvider();
    const invoice = await storage.markClaimableReclaimed(invoiceId, balanceId, claimTxHash, reclaimedAt);
    if (!invoice) throw Object.assign(new Error('Claimable balance is no longer available for this invoice'), { code: 'CLAIMABLE_CONFLICT', status: 409 });
    invalidateProofPdf(invoiceId);
    return invoice;
  }

  async markAsRefunded(invoiceId: string, refundTxHash: string, ledger?: number, refundedAt?: Date): Promise<any> {
    const storage = await this.storageProvider();
    const invoice = await storage.getInvoiceById(invoiceId);
    if (!invoice || (invoice.status !== 'PAID' && !(invoice.settlement === 'escrow' && invoice.status === 'ESCROWED'))) {
      throw Object.assign(new Error('Only a paid invoice can be refunded'), { code: 'INVOICE_NOT_PAID', status: 400 });
    }
    const outboxEvents = await prepareWebhookDeliveries('invoice.refunded', {
      ...invoice,
      status: 'REFUNDED',
      refundTxHash,
      refundedAt: refundedAt ?? new Date(),
      refundLedger: ledger,
    });
    const updated = await storage.markAsRefunded(invoiceId, refundTxHash, { ledger, refundedAt }, outboxEvents);
    if (!updated) throw Object.assign(new Error('Invoice not found'), { code: 'NOT_FOUND', status: 404 });
    // A cached proof no longer shows the refund.
    invalidateProofPdf(invoiceId);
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

    const storage = await this.storageProvider();
    // Load without the status filter: a pending invoice that has just passed
    // its expiry is expired here first, so it is listed under EXPIRED and not
    // under PENDING, without sweeping every seller's invoices on each read.
    let invoices = await storage.getAllInvoices();

    invoices = invoices.filter(
      (invoice) => invoice.sellerPublicKey === sellerPublicKey
    );
    invoices = await Promise.all(invoices.map((invoice) => this.expireIfDue(invoice)));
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

  async getPendingInvoices(): Promise<any[]> {
    const storage = await this.storageProvider();
    return storage.getAllInvoices({ status: 'PENDING' });
  }

  async getAllInvoices(): Promise<any[]> {
    const storage = await this.storageProvider();
    return storage.getAllInvoices();
  }

  /**
   * Cancel an invoice
   */
  async cancelInvoice(invoiceId: string, sellerPublicKey: string): Promise<any> {
    const storage = await this.storageProvider();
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

    const voided = await storage.updateInvoice(invoiceId, { status: 'CANCELLED' });
    if (voided) void enqueueWebhookEvent('invoice.voided', voided);
    emailHook('voided', () => getEmailOutbox().onInvoiceClosed(invoiceId, 'invoice-voided'));
    return voided;
  }

  /**
   * Update the description of a pending invoice for its owning seller.
   */
  async updateDescription(
    invoiceId: string,
    sellerPublicKey: string,
    description: string,
  ): Promise<any> {
    const storage = await this.storageProvider();
    const invoice = await storage.getInvoiceById(invoiceId);

    // Another seller's invoice looks the same as a missing one.
    if (!invoice || invoice.sellerPublicKey !== sellerPublicKey) {
      throw Object.assign(new Error('Invoice not found'), {
        code: 'INVOICE_NOT_FOUND',
        status: 404,
      });
    }

    if (invoice.status !== 'PENDING') {
      throw Object.assign(new Error('Only a pending invoice can be edited'), {
        code: 'NOT_EDITABLE',
        status: 400,
      });
    }

    return storage.updateInvoice(invoiceId, { description });
  }

  /** Mark a pending invoice as uncollectible for its owning seller. */
  async markUncollectible(invoiceId: string, sellerPublicKey: string): Promise<any> {
    const storage = await this.storageProvider();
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

    const closed = await storage.updateInvoice(invoiceId, { status: 'UNCOLLECTIBLE' });
    if (closed) void enqueueWebhookEvent('invoice.uncollectible', closed);
    emailHook('uncollectible', () =>
      getEmailOutbox().onInvoiceClosed(invoiceId, 'invoice-uncollectible'),
    );
    return closed;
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
    const storage = await this.storageProvider();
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
    logger.info('Invoice expiry extended', { invoiceId });
    if (updated) emailHook('extended', () => getEmailOutbox().onExpiryChanged(updated));
    return updated;
  }

  /**
   * The active backend, narrowed to the append-only history methods.
   */
  private async historyStore(): Promise<
    InvoiceStore & Required<Pick<InvoiceStore, 'appendStatusEvent' | 'getStatusHistory'>>
  > {
    const storage = await this.storageProvider();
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
    const storage = await this.storageProvider();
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
    const storage = await this.storageProvider();
    if (!(await storage.getInvoiceById(invoiceId))) {
      throw new Error('Invoice not found');
    }
    const history = await this.historyStore();
    return history.getStatusHistory(invoiceId);
  }

  /** Extend the settlement window and record the EXTENDED transition. */
  async extendInvoice(invoiceId: string, days: number): Promise<any> {
    const storage = await this.storageProvider();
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
    const storage = await this.storageProvider();
    const invoice = await storage.getInvoiceById(invoiceId);
    if (!invoice || invoice.status !== 'PENDING') {
      throw new Error('Invoice not found or not pending');
    }

    const history = await this.historyStore();
    await history.appendStatusEvent(invoiceId, 'PARTIALLY_PAID', txHash);
    void enqueueWebhookEvent('invoice.partially_paid', {
      ...invoice,
      status: 'PARTIALLY_PAID',
      paymentTxHash: txHash ?? invoice.paymentTxHash,
    });
    return invoice;
  }

  /** Record one verified refund against a payment. */
  async recordRefund(invoiceId: string, refund: InvoiceRefund): Promise<any> {
    const storage = await this.storageProvider();
    const updated = await storage.recordRefund(invoiceId, refund);
    if (!updated) {
      throw Object.assign(new Error('Refund could not be recorded'), { code: 'REFUND_CONFLICT', status: 409 });
    }
    invalidateProofPdf(invoiceId);
    if (updated.status === 'REFUNDED' && updated.refundTxHash === refund.txHash) {
      await enqueueWebhookEvent('invoice.refunded', updated);
    }
    return updated;
  }

  /**
   * Record the single on-chain anchor for a paid invoice.
   *
   * The canonical digest is recomputed from the stored invoice and compared
   * before anything is written — the backend never signs and never accepts a
   * digest that would not satisfy the contract.
   */
  async anchorProof(invoiceId: string, digest: string, txHash: string): Promise<any> {
    const storage = await this.storageProvider();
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
    if (invoice.batchAnchor) {
      throw new AnchorError(AnchorErrorCode.ALREADY_ANCHORED, 'Invoice is already batch anchored');
    }
    if (!canonicalDigestMatches(invoice, digest)) {
      throw new AnchorError(AnchorErrorCode.DIGEST_MISMATCH, 'Digest does not match the invoice');
    }
    if (!/^[0-9a-fA-F]{64}$/.test(txHash)) {
      throw new AnchorError(AnchorErrorCode.INVALID_TX_HASH, 'Invalid anchoring transaction hash');
    }

    let anchorLedgerKey: string | undefined;
    const contractId = getAnchorContractId();
    if (contractId) {
      try {
        anchorLedgerKey = buildAnchorLedgerKeyXdr(contractId, invoice.sellerPublicKey, invoice.id);
      } catch {
        // Non-standard test keys skip automatic ledger-key derivation.
      }
    }

    const updated = await storage.updateInvoice(invoiceId, {
      anchoringTxHash: txHash,
      ...(anchorLedgerKey ? { anchorLedgerKey } : {}),
    });
    if (!updated) {
      throw new AnchorError(AnchorErrorCode.INVOICE_NOT_FOUND, 'Invoice not found');
    }
    // A cached proof no longer shows the anchor.
    invalidateProofPdf(invoiceId);
    return updated;
  }

  /**
   * Expire this one invoice if it is still pending and past due, publishing
   * the `expired` event, and return its current state. Cheap when nothing is
   * due: no write happens.
   */
  async expireIfDue<T extends { id: string; status: string; expiresAt: Date | string } | null | undefined>(
    invoice: T,
  ): Promise<T> {
    if (!invoice || invoice.status !== 'PENDING' || !isInvoiceExpired(invoice)) {
      return invoice;
    }
    const storage = await this.storageProvider();
    const expired = (await storage.expireInvoice(invoice.id)) ?? invoice;
    if (expired.status === 'EXPIRED') void enqueueWebhookEvent('invoice.expired', expired);
    return expired as T;
  }

  /**
   * Mark expired invoices
   */
  async markExpiredInvoices(expiredBefore?: Date): Promise<number> {
    const storage = await this.storageProvider();
    const cutoff = (expiredBefore ?? new Date()).getTime();
    const candidates = (await storage.getAllInvoices({ status: 'PENDING' })).filter((invoice: any) => {
      const expiresAt = new Date(invoice.expiresAt).getTime();
      return Number.isFinite(expiresAt) && expiresAt <= cutoff;
    });
    const count = await storage.markExpiredInvoices(expiredBefore);
    if (count > 0 && candidates.length > 0) {
      const ids = new Set(candidates.map((invoice: any) => invoice.id));
      const expired = await storage.getAllInvoices({ status: 'EXPIRED' });
      for (const invoice of expired) {
        if (ids.has(invoice.id)) void enqueueWebhookEvent('invoice.expired', invoice);
      }
    }
    return count;
  }

  /**
   * Get invoice statistics
   */
  async getInvoiceStats(sellerPublicKey: string): Promise<any> {
    const storage = await this.storageProvider();
    return [await storage.getStats(sellerPublicKey)];
  }
}

export const createInvoiceService = (storageProvider: () => Promise<InvoiceStore> = getStorage) => new InvoiceService(storageProvider);

export default createInvoiceService();
