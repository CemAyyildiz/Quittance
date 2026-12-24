/**
 * Deterministic Merkle tree over canonical receipt digests.
 *
 * The rules match `contracts/quittance_receipt_hash/src/merkle.rs` byte for
 * byte:
 *
 * - leaves are sorted ascending by their raw 32-byte value;
 * - `leafHash = SHA256(0x00 || leaf)`;
 * - `nodeHash(left, right) = SHA256(0x01 || left || right)`;
 * - adjacent nodes are paired, and an odd last node is duplicated and hashed
 *   with itself;
 * - a proof is the sibling list from the leaf level up to the level below the
 *   root; the leaf index selects the left/right position at each step.
 *
 * Duplicate digests are supported by the tree itself. The API layer rejects
 * them inside one batch because a digest would otherwise identify two
 * invoices unambiguously.
 */
import { createHash } from 'crypto';

export const LEAF_PREFIX = Buffer.from([0x00]);
export const NODE_PREFIX = Buffer.from([0x01]);
export const DIGEST_BYTES = 32;

export interface MerkleLeaf {
  /** Canonical receipt digest, lowercase hex. */
  digest: string;
  /** Position in the sorted leaf list. */
  index: number;
  /** Sibling hashes from the leaf level to the level below the root. */
  proof: string[];
}

export interface MerkleTree {
  /** Lowercase hex root. */
  root: string;
  leafCount: number;
  leaves: MerkleLeaf[];
}

function sha256(...parts: Buffer[]): Buffer {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

export function digestToBuffer(digest: string): Buffer {
  if (typeof digest !== 'string' || !new RegExp(`^[0-9a-fA-F]{${DIGEST_BYTES * 2}}$`).test(digest)) {
    throw new Error('Merkle leaves must be 32 bytes of hexadecimal');
  }
  return Buffer.from(digest, 'hex');
}

export function leafHash(leaf: Buffer): Buffer {
  if (leaf.length !== DIGEST_BYTES) throw new Error('Merkle leaf must be 32 bytes');
  return sha256(LEAF_PREFIX, leaf);
}

export function nodeHash(left: Buffer, right: Buffer): Buffer {
  if (left.length !== DIGEST_BYTES || right.length !== DIGEST_BYTES) {
    throw new Error('Merkle node children must be 32 bytes');
  }
  return sha256(NODE_PREFIX, left, right);
}

function sortLeaves(digests: string[]): Buffer[] {
  return digests.map(digestToBuffer).sort(Buffer.compare);
}

function buildLevels(leaves: Buffer[]): Buffer[][] {
  const levels: Buffer[][] = [leaves.map(leafHash)];
  while (levels[levels.length - 1].length > 1) {
    const current = levels[levels.length - 1];
    const next: Buffer[] = [];
    for (let index = 0; index < current.length; index += 2) {
      const left = current[index];
      const right = index + 1 < current.length ? current[index + 1] : left;
      next.push(nodeHash(left, right));
    }
    levels.push(next);
  }
  return levels;
}

function proofFor(index: number, levels: Buffer[][]): Buffer[] {
  const proof: Buffer[] = [];
  let position = index;
  for (const level of levels.slice(0, -1)) {
    const sibling = position ^ 1;
    proof.push(sibling < level.length ? level[sibling] : level[position]);
    position >>= 1;
  }
  return proof;
}

/** Build a tree and one proof per sorted leaf. */
export function buildMerkleTree(digests: string[]): MerkleTree {
  if (digests.length === 0) throw new Error('A Merkle tree needs at least one leaf');
  const sorted = sortLeaves(digests);
  const levels = buildLevels(sorted);
  const root = levels[levels.length - 1][0];
  return {
    root: root.toString('hex'),
    leafCount: sorted.length,
    leaves: sorted.map((leaf, index) => ({
      digest: leaf.toString('hex'),
      index,
      proof: proofFor(index, levels).map((sibling) => sibling.toString('hex')),
    })),
  };
}

/** Recompute a root from a leaf, proof and index. */
export function rootFromProof(leaf: string, proof: string[], index: number): string {
  let current = leafHash(digestToBuffer(leaf));
  let position = index;
  for (const sibling of proof) {
    const siblingBuffer = digestToBuffer(sibling);
    current = position & 1
      ? nodeHash(siblingBuffer, current)
      : nodeHash(current, siblingBuffer);
    position >>= 1;
  }
  return current.toString('hex');
}

/** True when `proof` proves `leaf` at `index` under `root`. */
export function verifyMerkleProof(
  root: string,
  leaf: string,
  proof: string[],
  index: number,
  leafCount: number,
): boolean {
  if (leafCount === 0 || index < 0 || index >= leafCount) return false;
  try {
    return rootFromProof(leaf, proof, index) === root.toLowerCase();
  } catch {
    return false;
  }
}
