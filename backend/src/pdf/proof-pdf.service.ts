/**
 * Proof PDFs from the stored invoice, cached by digest and document state
 * (issue #1262).
 */
import { createHash } from 'crypto';

import type { Invoice } from '../storage/memory-storage';
import { proofPdfCache, type CachedProof, type ProofPdfCache } from './proof-cache';
import { buildProofModel, proofModelHash, type ProofModel, type ProofNetwork } from './proof-model';
import { ProofRenderPool } from './proof-render-pool';

export interface ProofAudience {
  /** The owning seller sees their own email; payer links do not. */
  includeSellerEmail: boolean;
  /** Seller opt-in only. */
  includeCustomerEmail: boolean;
}

export interface ProofPdfResult {
  pdf: Buffer;
  sha256: string;
  etag: string;
  filename: string;
  cache: 'hit' | 'miss';
  model: ProofModel;
}

export interface ProofPdfServiceOptions {
  pool?: Pick<ProofRenderPool, 'render' | 'close'>;
  cache?: ProofPdfCache;
  network?: () => ProofNetwork;
  frontendUrl?: () => string;
}

export function proofNetwork(): ProofNetwork {
  return process.env.STELLAR_NETWORK?.trim().toUpperCase() === 'PUBLIC' ? 'PUBLIC' : 'TESTNET';
}

/**
 * Same convention as the frontend's buildProofPdfFilename:
 * invoice-proof-{number or id}-{UTC paid date}.pdf, never an email or a key.
 */
export function proofPdfFilename(invoice: { id: string; paidAt?: Date | string; invoiceNumber?: string }): string {
  const label = String(invoice.invoiceNumber ?? '').trim() || invoice.id;
  const safeLabel =
    label
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'invoice';
  const paid = invoice.paidAt ? new Date(invoice.paidAt) : undefined;
  const paidUtc = paid && !Number.isNaN(paid.getTime()) ? paid.toISOString().slice(0, 10) : 'unknown-date';
  return `invoice-proof-${safeLabel}-${paidUtc}.pdf`;
}

export class ProofPdfService {
  private readonly pool: Pick<ProofRenderPool, 'render' | 'close'>;
  private readonly cache: ProofPdfCache;
  private readonly network: () => ProofNetwork;
  private readonly frontendUrl: () => string;
  private readonly inflight = new Map<string, Promise<CachedProof>>();

  constructor(options: ProofPdfServiceOptions = {}) {
    this.pool = options.pool ?? new ProofRenderPool();
    this.cache = options.cache ?? proofPdfCache;
    this.network = options.network ?? proofNetwork;
    this.frontendUrl = options.frontendUrl ?? (() => process.env.FRONTEND_URL || 'http://localhost:3000');
  }

  /** Throws ProofUnavailableError, or a render error from the pool. */
  async render(invoice: Invoice, audience: ProofAudience): Promise<ProofPdfResult> {
    const model = buildProofModel(
      audience.includeSellerEmail ? invoice : { ...invoice, sellerEmail: undefined },
      {
        network: this.network(),
        frontendUrl: this.frontendUrl(),
        includeCustomerEmail: audience.includeCustomerEmail,
      },
    );
    const key = `${invoice.id}:${model.digest.hex}:${proofModelHash(model)}`;
    const filename = proofPdfFilename({
      id: invoice.id,
      paidAt: model.paidAt,
      invoiceNumber: model.invoiceNumber,
    });

    const cached = this.cache.get(key);
    if (cached) return this.result(cached, model, filename, 'hit');

    // Identical concurrent requests share one render.
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.pool
        .render(model)
        .then((pdf) => {
          const entry: CachedProof = {
            invoiceId: invoice.id,
            pdf,
            sha256: createHash('sha256').update(pdf).digest('hex'),
          };
          this.cache.set(key, entry);
          return entry;
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    return this.result(await pending, model, filename, 'miss');
  }

  invalidate(invoiceId: string): void {
    this.cache.invalidate(invoiceId);
  }

  close(): Promise<void> {
    return this.pool.close();
  }

  private result(entry: CachedProof, model: ProofModel, filename: string, cache: 'hit' | 'miss'): ProofPdfResult {
    return { pdf: entry.pdf, sha256: entry.sha256, etag: `"${entry.sha256}"`, filename, cache, model };
  }
}

let instance: ProofPdfService | undefined;

export function getProofPdfService(): ProofPdfService {
  if (!instance) instance = new ProofPdfService();
  return instance;
}

/** For tests. */
export function setProofPdfService(service: ProofPdfService | undefined): void {
  instance = service;
}
