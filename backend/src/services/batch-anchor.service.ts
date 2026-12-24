/**
 * Batch anchoring: build one Merkle tree from a seller's paid, unanchored
 * invoices and persist the proof for each invoice after the seller's
 * `anchor_batch(seller, root, leaf_count)` transaction is confirmed.
 */
import { getStorage } from '../storage/storage-factory';
import type { BatchAnchorRecord, Invoice } from '../storage/memory-storage';
import {
  AnchorError,
  AnchorErrorCode,
  computeCanonicalDigest,
} from '../utils/canonical-proof';
import { buildMerkleTree, verifyMerkleProof } from '../utils/merkle-anchor';

/** Matches the contract's `MAX_BATCH_LEAVES` bound. */
export const MAX_BATCH_LEAVES = 64;

export interface BatchAnchorPlanLeaf {
  invoiceId: string;
  digest: string;
  index: number;
  proof: string[];
}

export interface BatchAnchorPlan {
  seller: string;
  root: string;
  leafCount: number;
  leaves: BatchAnchorPlanLeaf[];
  /** Invoice records in request order, paired with their plan leaf. */
  invoices: Invoice[];
}

function assertIds(invoiceIds: unknown): string[] {
  if (!Array.isArray(invoiceIds) || invoiceIds.length === 0) {
    throw new AnchorError(AnchorErrorCode.BATCH_INELIGIBLE, 'Select at least one paid invoice');
  }
  if (invoiceIds.length > MAX_BATCH_LEAVES) {
    throw new AnchorError(
      AnchorErrorCode.BATCH_TOO_LARGE,
      `A batch can contain at most ${MAX_BATCH_LEAVES} invoices`,
    );
  }
  const seen = new Set<string>();
  for (const id of invoiceIds) {
    if (typeof id !== 'string' || !id) {
      throw new AnchorError(AnchorErrorCode.BATCH_INELIGIBLE, 'Invoice ids must be strings');
    }
    if (seen.has(id)) {
      throw new AnchorError(AnchorErrorCode.BATCH_INELIGIBLE, 'Invoice ids must be unique');
    }
    seen.add(id);
  }
  return invoiceIds as string[];
}

/**
 * Build the batch plan for `invoiceIds`.
 *
 * `alreadyRecordedTx` lets a confirmation retry reuse invoices that were
 * already marked with the same transaction; any other anchored invoice is
 * rejected so a digest cannot be anchored twice.
 */
export async function planBatchAnchor(
  seller: string,
  invoiceIds: unknown,
  alreadyRecordedTx?: string,
): Promise<BatchAnchorPlan> {
  const ids = assertIds(invoiceIds);
  const storage = await getStorage();
  const invoices: Invoice[] = [];

  for (const id of ids) {
    const invoice = await storage.getInvoiceById(id);
    if (!invoice || invoice.sellerPublicKey !== seller) {
      throw new AnchorError(AnchorErrorCode.INVOICE_NOT_FOUND, 'Invoice not found');
    }
    if (invoice.status !== 'PAID') {
      throw new AnchorError(AnchorErrorCode.INVOICE_NOT_PAID, 'Only paid invoices can be batch anchored');
    }
    if (invoice.anchoringTxHash) {
      throw new AnchorError(
        AnchorErrorCode.ALREADY_ANCHORED,
        'Invoice is already anchored individually',
      );
    }
    if (invoice.batchAnchor && invoice.batchAnchor.txHash !== alreadyRecordedTx) {
      throw new AnchorError(
        AnchorErrorCode.ALREADY_ANCHORED,
        'Invoice is already included in a batch anchor',
      );
    }
    invoices.push(invoice);
  }

  const digests = invoices.map((invoice) => computeCanonicalDigest(invoice));
  if (new Set(digests).size !== digests.length) {
    throw new AnchorError(
      AnchorErrorCode.DUPLICATE_DIGEST,
      'Two invoices in this batch have the same canonical digest',
    );
  }

  const tree = buildMerkleTree(digests);
  const invoiceByDigest = new Map(digests.map((digest, index) => [digest, invoices[index]]));
  const leaves = tree.leaves.map((leaf) => ({
    invoiceId: invoiceByDigest.get(leaf.digest)!.id,
    digest: leaf.digest,
    index: leaf.index,
    proof: leaf.proof,
  }));

  for (const leaf of leaves) {
    if (!verifyMerkleProof(tree.root, leaf.digest, leaf.proof, leaf.index, tree.leafCount)) {
      throw new Error('Generated Merkle proof does not verify');
    }
  }

  return { seller, root: tree.root, leafCount: tree.leafCount, leaves, invoices };
}

/** Persist the batch proof on every invoice after the transaction is verified. */
export async function recordBatchAnchor(
  plan: BatchAnchorPlan,
  txHash: string,
): Promise<Invoice[]> {
  if (!/^[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new AnchorError(AnchorErrorCode.INVALID_TX_HASH, 'Invalid batch anchoring transaction hash');
  }
  const storage = await getStorage();
  const byId = new Map(plan.leaves.map((leaf) => [leaf.invoiceId, leaf]));
  const updated: Invoice[] = [];

  for (const invoice of plan.invoices) {
    const leaf = byId.get(invoice.id)!;
    const batchAnchor: BatchAnchorRecord = {
      root: plan.root,
      txHash,
      leafIndex: leaf.index,
      leafCount: plan.leafCount,
      proof: leaf.proof,
    };
    const next = await storage.updateInvoice(invoice.id, { batchAnchor });
    if (!next) {
      throw new AnchorError(AnchorErrorCode.INVOICE_NOT_FOUND, 'Invoice not found');
    }
    updated.push(next);
  }
  return updated;
}

/** Batch proof for one invoice, or `undefined` when it is not batch anchored. */
export async function getBatchAnchorProof(
  seller: string,
  invoiceId: string,
): Promise<{ invoice: Invoice; digest: string; batchAnchor: BatchAnchorRecord } | undefined> {
  const storage = await getStorage();
  const invoice = await storage.getInvoiceById(invoiceId);
  if (!invoice || invoice.sellerPublicKey !== seller) return undefined;
  if (!invoice.batchAnchor) return undefined;
  return {
    invoice,
    digest: computeCanonicalDigest(invoice),
    batchAnchor: invoice.batchAnchor,
  };
}
