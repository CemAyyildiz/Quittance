//! Domain-separated Merkle tree helpers for batch receipt anchoring.
//!
//! Leaves are canonical 32-byte receipt digests (the same digest produced by
//! [`crate::compute`] and by the contract's `anchor_receipt` entry point).
//!
//! # Hashing rules
//!
//! * `leaf_hash(leaf) = SHA256(0x00 || leaf)`
//! * `node_hash(left, right) = SHA256(0x01 || left || right)`
//!
//! The distinct `0x00`/`0x01` prefixes stop an internal node value from being
//! accepted as a leaf (second-preimage confusion). Leaves are ordered by the
//! caller; the backend sorts canonical receipt digests before building a tree
//! (the same raw-byte ordering convention as
//! `settlement_batch_id::batch::sorted`). Child order is therefore fixed:
//! `left` is the even-positioned child and `right` the odd-positioned one,
//! and a proof is verified against the leaf index.
//!
//! At every level, adjacent nodes are paired. When a level has an odd number
//! of nodes, the last node is duplicated and hashed with itself, so every
//! level above the leaves is even and every leaf has exactly one sibling per
//! level. A tree with one leaf has the leaf hash as its root and an empty
//! proof. A proof is the sibling list from the leaf level up to the level
//! below the root; the leaf index decides whether the running hash is the
//! left or right child at each step.

use soroban_sdk::{Bytes, BytesN, Env, Vec};

/// Prefix byte used when hashing a leaf.
pub const LEAF_PREFIX: u8 = 0x00;
/// Prefix byte used when hashing an internal node.
pub const NODE_PREFIX: u8 = 0x01;

/// Hash a leaf with the domain-separation prefix.
pub fn leaf_hash(env: &Env, leaf: &BytesN<32>) -> BytesN<32> {
    let mut buffer = [0u8; 33];
    buffer[0] = LEAF_PREFIX;
    buffer[1..].copy_from_slice(&leaf.to_array());
    env.crypto().sha256(&Bytes::from_array(env, &buffer)).into()
}

/// Hash two ordered children with the domain-separation prefix.
pub fn node_hash(env: &Env, left: &BytesN<32>, right: &BytesN<32>) -> BytesN<32> {
    let mut buffer = [0u8; 65];
    buffer[0] = NODE_PREFIX;
    buffer[1..33].copy_from_slice(&left.to_array());
    buffer[33..].copy_from_slice(&right.to_array());
    env.crypto().sha256(&Bytes::from_array(env, &buffer)).into()
}

/// Compute the root of a non-empty leaf set, or `None` for an empty set.
pub fn compute_root(env: &Env, leaves: &Vec<BytesN<32>>) -> Option<BytesN<32>> {
    if leaves.is_empty() {
        return None;
    }

    let mut level: Vec<BytesN<32>> = Vec::new(env);
    for leaf in leaves.iter() {
        level.push_back(leaf_hash(env, &leaf));
    }

    while level.len() > 1 {
        let mut next: Vec<BytesN<32>> = Vec::new(env);
        let mut index = 0;
        while index < level.len() {
            let left = level.get(index).unwrap();
            if index + 1 < level.len() {
                next.push_back(node_hash(env, &left, &level.get(index + 1).unwrap()));
            } else {
                next.push_back(node_hash(env, &left, &left));
            }
            index += 2;
        }
        level = next;
    }

    level.get(0)
}

/// Verify `proof` for `leaf` at `index` against `root`.
///
/// Returns `false` when the index is outside `leaf_count` or when the proof
/// cannot produce `root`. An empty proof verifies only a one-leaf tree.
pub fn verify(
    env: &Env,
    root: &BytesN<32>,
    leaf: &BytesN<32>,
    proof: &Vec<BytesN<32>>,
    index: u32,
    leaf_count: u32,
) -> bool {
    if leaf_count == 0 || index >= leaf_count {
        return false;
    }

    let mut current = leaf_hash(env, leaf);
    let mut position = index;
    for sibling in proof.iter() {
        current = if position & 1 == 0 {
            node_hash(env, &current, &sibling)
        } else {
            node_hash(env, &sibling, &current)
        };
        position >>= 1;
    }
    current == *root
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::Env;

    fn leaf(env: &Env, byte: u8) -> BytesN<32> {
        BytesN::from_array(env, &[byte; 32])
    }

    #[test]
    fn single_leaf_root_is_its_leaf_hash() {
        let env = Env::default();
        let mut leaves = Vec::new(&env);
        leaves.push_back(leaf(&env, 1));
        assert_eq!(
            compute_root(&env, &leaves),
            Some(leaf_hash(&env, &leaf(&env, 1)))
        );
        assert!(verify(
            &env,
            &compute_root(&env, &leaves).unwrap(),
            &leaf(&env, 1),
            &Vec::new(&env),
            0,
            1
        ));
    }

    #[test]
    fn node_hash_is_order_dependent() {
        let env = Env::default();
        assert_ne!(
            node_hash(&env, &leaf(&env, 1), &leaf(&env, 2)),
            node_hash(&env, &leaf(&env, 2), &leaf(&env, 1))
        );
    }

    #[test]
    fn leaf_and_node_prefixes_differ() {
        let env = Env::default();
        // A leaf equal to an internal node value must not verify as that node.
        let a = leaf(&env, 1);
        let b = leaf(&env, 2);
        let node = node_hash(&env, &a, &b);
        assert_ne!(leaf_hash(&env, &node), node);
    }
}
