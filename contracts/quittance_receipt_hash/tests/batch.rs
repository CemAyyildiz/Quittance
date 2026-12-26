//! Merkle batch anchoring and inclusion verification tests (issue #1236).
//!
//! Reference vectors are shared with the backend (`testdata/merkle-vectors.json`)
//! so the contract and the TypeScript tree builder cannot drift.

mod common;

use common::AnchorHarness;
use quittance_receipt_hash::{merkle, AnchorError, MAX_PROOF_LEN};
use seller_suspension_flag::SellerSuspensionFlag;
use serde_json::Value;
use soroban_sdk::testutils::{Address as _, Events};
use soroban_sdk::xdr::ContractEventBody;
use soroban_sdk::{symbol_short, Address, BytesN, Env, Symbol, TryFromVal, Val, Vec};

const VECTORS: &str = include_str!("../../../testdata/merkle-vectors.json");

fn bytes32(env: &Env, hex: &str) -> BytesN<32> {
    assert_eq!(hex.len(), 64, "vector hash must be 32 bytes of hex");
    let mut raw = [0u8; 32];
    for (index, byte) in raw.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).unwrap();
    }
    BytesN::from_array(env, &raw)
}

fn proof_vec(env: &Env, proof: &Value) -> Vec<BytesN<32>> {
    let mut out = Vec::new(env);
    for item in proof.as_array().unwrap() {
        out.push_back(bytes32(env, item.as_str().unwrap()));
    }
    out
}

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

fn anchor_from_vectors(h: &AnchorHarness, vector: &Value) -> BytesN<32> {
    let root = bytes32(&h.env, vector["root"].as_str().unwrap());
    let leaves = vector["leaves"].as_array().unwrap().len() as u32;
    h.client().anchor_batch(&h.sellers[0], &root, &leaves);
    root
}

#[test]
fn shared_reference_vectors_verify() {
    let h = AnchorHarness::new(true);
    let data = vectors();
    for vector in data["vectors"].as_array().unwrap() {
        let root = anchor_from_vectors(&h, vector);
        let leaves = vector["leaves"].as_array().unwrap();
        let leaf_count = leaves.len() as u32;
        for entry in vector["proofs"].as_array().unwrap() {
            let index = entry["index"].as_u64().unwrap() as u32;
            let leaf = bytes32(&h.env, leaves[index as usize].as_str().unwrap());
            let proof = proof_vec(&h.env, &entry["proof"]);
            assert!(
                h.client()
                    .verify_inclusion(&h.sellers[0], &root, &leaf, &proof, &index),
                "vector {} index {index} must verify",
                vector["name"].as_str().unwrap()
            );
            assert_eq!(
                leaf_count,
                vector["leaves"].as_array().unwrap().len() as u32
            );
        }
    }
}

#[test]
fn tampered_proofs_and_wrong_indices_do_not_verify() {
    let h = AnchorHarness::new(true);
    let data = vectors();
    let vector = &data["vectors"].as_array().unwrap()[3]; // 7 leaves
    let root = anchor_from_vectors(&h, vector);
    let leaves = vector["leaves"].as_array().unwrap();
    let entry = &vector["proofs"].as_array().unwrap()[2];
    let index = entry["index"].as_u64().unwrap() as u32;
    let leaf = bytes32(&h.env, leaves[index as usize].as_str().unwrap());
    let proof = proof_vec(&h.env, &entry["proof"]);

    let mut tampered = Vec::new(&h.env);
    for (position, sibling) in proof.iter().enumerate() {
        let mut raw = sibling.to_array();
        if position == 0 {
            raw[0] ^= 0x01;
        }
        tampered.push_back(BytesN::from_array(&h.env, &raw));
    }
    assert!(!h
        .client()
        .verify_inclusion(&h.sellers[0], &root, &leaf, &tampered, &index));

    let wrong = (index + 1) % leaves.len() as u32;
    assert!(!h
        .client()
        .verify_inclusion(&h.sellers[0], &root, &leaf, &proof, &wrong));
}

#[test]
fn an_over_long_proof_is_rejected() {
    let h = AnchorHarness::new(true);
    let root = bytes32(&h.env, &"11".repeat(32));
    h.client().anchor_batch(&h.sellers[0], &root, &1);

    let mut proof = Vec::new(&h.env);
    for _ in 0..=MAX_PROOF_LEN {
        proof.push_back(BytesN::from_array(&h.env, &[0u8; 32]));
    }
    assert_eq!(
        h.client()
            .try_verify_inclusion(
                &h.sellers[0],
                &root,
                &BytesN::from_array(&h.env, &[0u8; 32]),
                &proof,
                &0,
            )
            .unwrap_err()
            .unwrap(),
        AnchorError::ProofTooLong
    );
}

#[test]
fn an_internal_node_value_cannot_be_substituted_for_a_leaf() {
    let h = AnchorHarness::new(true);
    let a = BytesN::from_array(&h.env, &[0x11; 32]);
    let b = BytesN::from_array(&h.env, &[0x22; 32]);
    let leaf_a = merkle::leaf_hash(&h.env, &a);
    let leaf_b = merkle::leaf_hash(&h.env, &b);
    let root = merkle::node_hash(&h.env, &leaf_a, &leaf_b);
    h.client().anchor_batch(&h.sellers[0], &root, &2);

    let mut proof = Vec::new(&h.env);
    proof.push_back(leaf_b.clone());
    assert!(
        h.client()
            .verify_inclusion(&h.sellers[0], &root, &a, &proof, &0),
        "the real leaf must verify"
    );
    assert!(
        !h.client()
            .verify_inclusion(&h.sellers[0], &root, &root, &proof, &0),
        "an internal node value must not verify as a leaf"
    );
}

#[test]
fn two_sellers_can_anchor_the_same_root_independently() {
    let h = AnchorHarness::new(true);
    let root = bytes32(&h.env, &"33".repeat(32));
    h.client().anchor_batch(&h.sellers[0], &root, &2);
    h.client().anchor_batch(&h.sellers[1], &root, &2);

    assert!(h.client().get_batch(&h.sellers[0], &root).is_some());
    assert!(h.client().get_batch(&h.sellers[1], &root).is_some());

    let mut proof = Vec::new(&h.env);
    proof.push_back(BytesN::from_array(&h.env, &[0x44; 32]));
    // No leaf can verify under a root that was not built from it, but both
    // sellers get their own batch record and neither call is blocked.
    assert!(!h.client().verify_inclusion(
        &h.sellers[0],
        &root,
        &BytesN::from_array(&h.env, &[0x44; 32]),
        &proof,
        &0,
    ));
}

#[test]
fn batch_anchors_are_write_once() {
    let h = AnchorHarness::new(true);
    let root = bytes32(&h.env, &"55".repeat(32));
    h.client().anchor_batch(&h.sellers[0], &root, &3);

    assert_eq!(
        h.client()
            .try_anchor_batch(&h.sellers[0], &root, &3)
            .unwrap_err()
            .unwrap(),
        AnchorError::BatchAlreadyAnchored
    );
    let batch = h.client().get_batch(&h.sellers[0], &root).unwrap();
    assert_eq!(batch.leaf_count, 3);
    assert_eq!(batch.root, root);
}

#[test]
fn invalid_leaf_counts_are_rejected() {
    let h = AnchorHarness::new(true);
    let root = bytes32(&h.env, &"66".repeat(32));
    assert_eq!(
        h.client()
            .try_anchor_batch(&h.sellers[0], &root, &0)
            .unwrap_err()
            .unwrap(),
        AnchorError::InvalidLeafCount
    );
}

#[test]
fn batch_writes_honour_pause_and_policy() {
    let h = AnchorHarness::new(true);
    let root = bytes32(&h.env, &"77".repeat(32));

    h.client().pause();
    assert_eq!(
        h.client()
            .try_anchor_batch(&h.sellers[0], &root, &2)
            .unwrap_err()
            .unwrap(),
        AnchorError::Paused
    );
    h.client().unpause();

    let policy_admin = Address::generate(&h.env);
    let policy_id = h.env.register(SellerSuspensionFlag, (&policy_admin,));
    h.client().set_policy(&Some(policy_id.clone()));
    seller_suspension_flag::SellerSuspensionFlagClient::new(&h.env, &policy_id)
        .suspend(&h.sellers[0]);
    assert_eq!(
        h.client()
            .try_anchor_batch(&h.sellers[0], &root, &2)
            .unwrap_err()
            .unwrap(),
        AnchorError::SellerNotAllowed
    );
}

#[test]
fn verification_remains_available_while_paused() {
    let h = AnchorHarness::new(true);
    let data = vectors();
    let vector = &data["vectors"].as_array().unwrap()[1];
    let root = anchor_from_vectors(&h, vector);
    let leaves = vector["leaves"].as_array().unwrap();
    let entry = &vector["proofs"].as_array().unwrap()[0];
    let leaf = bytes32(&h.env, leaves[0].as_str().unwrap());
    let proof = proof_vec(&h.env, &entry["proof"]);

    h.client().pause();
    assert!(h
        .client()
        .verify_inclusion(&h.sellers[0], &root, &leaf, &proof, &0));
}

#[test]
fn anchoring_a_batch_publishes_an_event() {
    let h = AnchorHarness::new(true);
    let root = bytes32(&h.env, &"88".repeat(32));
    h.client().anchor_batch(&h.sellers[0], &root, &4);

    let events = h.env.events().all();
    let event = events.events().last().unwrap();
    let ContractEventBody::V0(body) = &event.body;
    let topic: Symbol = Symbol::try_from_val(
        &h.env,
        &Val::try_from_val(&h.env, body.topics.first().unwrap()).unwrap(),
    )
    .unwrap();
    assert_eq!(topic, symbol_short!("batch"));
}

#[test]
fn unknown_batches_and_out_of_range_indices_return_false() {
    let h = AnchorHarness::new(true);
    let root = bytes32(&h.env, &"99".repeat(32));
    let leaf = BytesN::from_array(&h.env, &[0u8; 32]);
    let proof = Vec::new(&h.env);
    assert!(!h
        .client()
        .verify_inclusion(&h.sellers[0], &root, &leaf, &proof, &0));

    h.client().anchor_batch(&h.sellers[0], &root, &1);
    assert!(!h
        .client()
        .verify_inclusion(&h.sellers[0], &root, &leaf, &proof, &1));
}

#[test]
fn merkle_helpers_match_the_shared_root_convention() {
    let h = AnchorHarness::new(true);
    let a = BytesN::from_array(&h.env, &[0x0a; 32]);
    let b = BytesN::from_array(&h.env, &[0x0b; 32]);
    let mut leaves = Vec::new(&h.env);
    leaves.push_back(a);
    leaves.push_back(b);
    let root = merkle::compute_root(&h.env, &leaves).unwrap();
    assert_eq!(
        root,
        merkle::node_hash(
            &h.env,
            &merkle::leaf_hash(&h.env, &leaves.get(0).unwrap()),
            &merkle::leaf_hash(&h.env, &leaves.get(1).unwrap())
        )
    );
}
