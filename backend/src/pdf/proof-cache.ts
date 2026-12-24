/**
 * Rendered proof PDFs, keyed by invoice, receipt digest and document state
 * (issue #1262). Bounded by total bytes, least recently used first out.
 *
 * Kept free of the PDF library so the invoice service can invalidate entries
 * on refund or anchor without loading the renderer.
 */
export interface CachedProof {
  invoiceId: string;
  pdf: Buffer;
  sha256: string;
}

export class ProofPdfCache {
  private entries = new Map<string, CachedProof>();
  private bytes = 0;

  constructor(private readonly maxBytes = 32 * 1024 * 1024) {}

  get(key: string): CachedProof | undefined {
    const entry = this.entries.get(key);
    if (entry) {
      // Refresh recency.
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  set(key: string, entry: CachedProof): void {
    if (entry.pdf.length > this.maxBytes) return;
    this.delete(key);
    this.entries.set(key, entry);
    this.bytes += entry.pdf.length;
    for (const [oldest, value] of this.entries) {
      if (this.bytes <= this.maxBytes) break;
      this.entries.delete(oldest);
      this.bytes -= value.pdf.length;
    }
  }

  /** Drop every cached file of an invoice: its refund or anchor changed what it shows. */
  invalidate(invoiceId: string): number {
    let removed = 0;
    for (const [key, value] of [...this.entries]) {
      if (value.invoiceId === invoiceId) {
        this.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get totalBytes(): number {
    return this.bytes;
  }

  private delete(key: string) {
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.bytes -= existing.pdf.length;
    }
  }
}

const maxBytes = Number(process.env.PROOF_PDF_CACHE_MAX_BYTES);
export const proofPdfCache = new ProofPdfCache(Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : undefined);

/** Called by the invoice service when a refund or anchor is recorded. */
export function invalidateProofPdf(invoiceId: string): void {
  proofPdfCache.invalidate(invoiceId);
}
