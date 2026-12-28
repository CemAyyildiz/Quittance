import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as StellarSdk from '@stellar/stellar-sdk';

import memoryStorage from '../src/storage/memory-storage';
import {
  MAX_BATCH_LEAVES,
  getBatchAnchorProof,
  planBatchAnchor,
  recordBatchAnchor,
} from '../src/services/batch-anchor.service';
import { AnchorErrorCode } from '../src/utils/canonical-proof';
import { buildMerkleTree, verifyMerkleProof } from '../src/utils/merkle-anchor';
import { verifyBatchAnchorTransaction } from '../src/utils/anchor-transaction';
import { NETWORK_PASSPHRASE } from '../src/config/stellar';

const vectors = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'testdata', 'merkle-vectors.json'), 'utf8'),
) as {
  vectors: Array<{
    name: string;
    leaves: string[];
    root: string;
    proofs: Array<{ index: number; proof: string[] }>;
  }>;
};

const seller = StellarSdk.Keypair.random().publicKey();
const otherSeller = StellarSdk.Keypair.random().publicKey();
const payer = StellarSdk.Keypair.random().publicKey();

function txHash(index: number): string {
  return index.toString(16).padStart(64, '0');
}

function paidInvoice(index: number, owner = seller) {
  const invoice = memoryStorage.createInvoice({
    id: `1111111${index.toString(16).padStart(1, '0')}-1111-1111-1111-111111111111`,
    sellerPublicKey: owner,
    amount: 10 + index,
    assetCode: 'XLM',
    memo: `BATCH-${owner.slice(0, 3)}-${index}`,
  });
  return memoryStorage.markAsPaid(invoice.id, txHash(index + 100), payer, {
    ledger: 1000 + index,
  })!;
}

describe('Merkle reference vectors', () => {
  it('matches every shared vector and verifies each proof', () => {
    for (const vector of vectors.vectors) {
      const tree = buildMerkleTree(vector.leaves);
      expect(tree.root, vector.name).toBe(vector.root);
      expect(tree.leafCount).toBe(vector.leaves.length);
      for (const entry of vector.proofs) {
        expect(
          verifyMerkleProof(
            tree.root,
            tree.leaves[entry.index].digest,
            entry.proof,
            entry.index,
            tree.leafCount,
          ),
          `${vector.name} index ${entry.index}`,
        ).toBe(true);
      }
    }
  });

  it('sorts leaves deterministically and supports odd-sized trees', () => {
    const leaves = [txHash(3), txHash(1), txHash(2)];
    const forward = buildMerkleTree(leaves);
    const reversed = buildMerkleTree([...leaves].reverse());
    expect(forward.root).toBe(reversed.root);
    expect(forward.leaves.map((leaf) => leaf.digest)).toEqual(
      [...leaves].sort((a, b) => Buffer.compare(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))),
    );
  });

  it('handles duplicate digests deterministically', () => {
    const tree = buildMerkleTree([txHash(1), txHash(1), txHash(2)]);
    expect(tree.leafCount).toBe(3);
    expect(verifyMerkleProof(tree.root, tree.leaves[0].digest, tree.leaves[0].proof, 0, 3)).toBe(true);
    expect(verifyMerkleProof(tree.root, tree.leaves[1].digest, tree.leaves[1].proof, 1, 3)).toBe(true);
  });
});

describe('batch anchor service', () => {
  beforeEach(() => memoryStorage.clear());

  it('prepares only paid, unanchored invoices for the requesting seller', async () => {
    const first = paidInvoice(1);
    const second = paidInvoice(2);
    const pending = memoryStorage.createInvoice({
      sellerPublicKey: seller,
      amount: 5,
      assetCode: 'XLM',
      memo: 'BATCH-PENDING',
    });
    const foreign = paidInvoice(3, otherSeller);

    await expect(planBatchAnchor(seller, [pending.id])).rejects.toMatchObject({
      code: AnchorErrorCode.INVOICE_NOT_PAID,
    });
    await expect(planBatchAnchor(seller, [foreign.id])).rejects.toMatchObject({
      code: AnchorErrorCode.INVOICE_NOT_FOUND,
    });

    const plan = await planBatchAnchor(seller, [first.id, second.id]);
    expect(plan.leafCount).toBe(2);
    expect(plan.root).toMatch(/^[0-9a-f]{64}$/);
    for (const leaf of plan.leaves) {
      expect(verifyMerkleProof(plan.root, leaf.digest, leaf.proof, leaf.index, plan.leafCount)).toBe(true);
    }
  });

  it('rejects invoices anchored individually or in another batch', async () => {
    const individual = paidInvoice(4);
    memoryStorage.updateInvoice(individual.id, { anchoringTxHash: 'cd'.repeat(32) });
    await expect(planBatchAnchor(seller, [individual.id])).rejects.toMatchObject({
      code: AnchorErrorCode.ALREADY_ANCHORED,
    });

    const batched = paidInvoice(5);
    const plan = await planBatchAnchor(seller, [batched.id]);
    await recordBatchAnchor(plan, 'ef'.repeat(32));
    await expect(planBatchAnchor(seller, [batched.id])).rejects.toMatchObject({
      code: AnchorErrorCode.ALREADY_ANCHORED,
    });
    expect((await getBatchAnchorProof(seller, batched.id))?.batchAnchor.txHash).toBe('ef'.repeat(32));
  });

  it('records a batch idempotently and isolates sellers', async () => {
    const first = paidInvoice(6);
    const second = paidInvoice(7);
    const plan = await planBatchAnchor(seller, [first.id, second.id]);
    const updated = await recordBatchAnchor(plan, 'aa'.repeat(32));
    expect(updated).toHaveLength(2);

    // A retry with the same transaction reuses the recorded invoices.
    const retryPlan = await planBatchAnchor(seller, [first.id, second.id], 'aa'.repeat(32));
    const retried = await recordBatchAnchor(retryPlan, 'aa'.repeat(32));
    expect(retried.map((invoice) => invoice.batchAnchor?.txHash)).toEqual([
      'aa'.repeat(32),
      'aa'.repeat(32),
    ]);

    // The other seller cannot read or include these invoices.
    expect(await getBatchAnchorProof(otherSeller, first.id)).toBeUndefined();
    await expect(planBatchAnchor(otherSeller, [first.id])).rejects.toMatchObject({
      code: AnchorErrorCode.INVOICE_NOT_FOUND,
    });
  });

  it('bounds batch size', async () => {
    const ids = Array.from({ length: MAX_BATCH_LEAVES + 1 }, (_, index) => `invoice-${index}`);
    await expect(planBatchAnchor(seller, ids)).rejects.toMatchObject({
      code: AnchorErrorCode.BATCH_TOO_LARGE,
    });
  });
});

describe('verifyBatchAnchorTransaction', () => {
  const contractId = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
  const otherContractId = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 9));
  const root = 'ab'.repeat(32);

  function args(selectedRoot = root, leafCount = 3, owner = seller) {
    return [
      new StellarSdk.Address(owner).toScVal(),
      StellarSdk.nativeToScVal(Buffer.from(selectedRoot, 'hex'), { type: 'bytes' }),
      StellarSdk.nativeToScVal(leafCount, { type: 'u32' }),
    ];
  }

  function envelope(
    source: string,
    callArgs: StellarSdk.xdr.ScVal[],
    fn = 'anchor_batch',
    contract = contractId,
  ) {
    return new StellarSdk.TransactionBuilder(new StellarSdk.Account(source, '1'), {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(new StellarSdk.Contract(contract).call(fn, ...callArgs))
      .setTimeout(30)
      .build()
      .toXDR();
  }

  const check = (envelopeXdr: string | undefined, status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND' = 'SUCCESS') =>
    verifyBatchAnchorTransaction({
      status,
      envelopeXdr,
      sellerPublicKey: seller,
      contractId,
      root,
      leafCount: 3,
    });

  it('accepts only the exact anchor_batch(seller, root, leaf_count) call in the signed envelope', () => {
    expect(check(envelope(seller, args()))).toEqual({ ok: true });

    expect(check(envelope(seller, args('cd'.repeat(32))))).toEqual({ ok: false, reason: 'WRONG_ROOT' });
    expect(check(envelope(seller, args(root, 4)))).toEqual({ ok: false, reason: 'WRONG_LEAF_COUNT' });
    expect(check(envelope(seller, args(root, 3, otherSeller)))).toEqual({
      ok: false,
      reason: 'WRONG_SELLER',
    });
    expect(check(envelope(seller, args(), 'anchor'))).toEqual({ ok: false, reason: 'WRONG_FUNCTION' });
    expect(check(envelope(seller, args(), 'anchor_batch', otherContractId))).toEqual({
      ok: false,
      reason: 'WRONG_CONTRACT',
    });
  });

  it('rejects a failed or unknown transaction, a missing envelope and a call the seller did not authorise', () => {
    expect(check(envelope(seller, args()), 'FAILED')).toEqual({ ok: false, reason: 'TX_FAILED' });
    expect(check(envelope(seller, args()), 'NOT_FOUND')).toEqual({ ok: false, reason: 'TX_NOT_FINAL' });
    expect(check(undefined)).toEqual({ ok: false, reason: 'INVALID_ENVELOPE' });
    expect(check('not-an-envelope')).toEqual({ ok: false, reason: 'INVALID_ENVELOPE' });
    // Right arguments, but sent by another account with no seller authorization entry.
    expect(check(envelope(otherSeller, args()))).toEqual({ ok: false, reason: 'NOT_AUTHORISED' });
  });
});
