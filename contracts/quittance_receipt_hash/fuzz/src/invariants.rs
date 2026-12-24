//! Invariants checked by the fuzz targets (issue #1277).
//!
//! This file depends only on `quittance_receipt_hash` and `soroban_sdk` so it
//! can be compiled both by the fuzz crate and, via `#[path]`, by the main
//! crate's `tests/fuzz_invariants.rs` on stable. Every check panics on a
//! violation, which libFuzzer and proptest both report as a failure.

use quittance_receipt_hash::{
    compute, compute_hex, Asset, DomainSeparator, ReceiptAnchor, ReceiptFieldsBuilder, DIGEST_LEN,
};
use soroban_sdk::testutils::{Address as _, EnvTestConfig};
use soroban_sdk::{Address, Env, String as SorobanString};

/// A fresh test `Env` that does not write SDK snapshot files on drop.
pub fn env() -> Env {
    Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    })
}

/// `decode_anchor_args`: `ReceiptAnchor::new` never panics, and
///
/// * it succeeds exactly when `digest_hex` is 64 hex digits (either case);
/// * on success the digest is [`DIGEST_LEN`] bytes, `digest_hex()` equals the
///   input lowercased, and the invoice id round-trips unchanged.
pub fn check_decode_anchor_args(env: &Env, invoice_id: &str, digest_hex: &str) {
    let is_canonical_hex =
        digest_hex.len() == 2 * DIGEST_LEN && digest_hex.bytes().all(|b| b.is_ascii_hexdigit());

    let seller = Address::generate(env);
    match ReceiptAnchor::new(env, seller.clone(), invoice_id, digest_hex, 7, 8) {
        Ok(record) => {
            assert!(
                is_canonical_hex,
                "accepted non-canonical hex {digest_hex:?}"
            );
            assert_eq!(record.digest.to_array().len(), DIGEST_LEN);
            assert_eq!(record.digest_hex(), digest_hex.to_ascii_lowercase());
            assert_eq!(record.invoice_id, SorobanString::from_str(env, invoice_id));
            assert_eq!(record.seller, seller);
            assert_eq!(record.anchored_ledger, 7);
            assert_eq!(record.anchored_at, 8);
        }
        Err(_) => assert!(!is_canonical_hex, "rejected valid hex {digest_hex:?}"),
    }
}

/// Receipt fields as plain data, built through the public builder.
#[derive(Clone, Debug)]
pub struct ReceiptInput {
    pub network: String,
    pub tx_hash: [u8; 32],
    pub ledger: u32,
    pub seller: String,
    pub payer: String,
    pub amount_stroops: i64,
    pub asset_code: String,
    pub asset_issuer: Option<String>,
    pub memo: Option<String>,
    pub invoice_id: Option<String>,
}

/// `digest_encoding`: hashing never panics, is deterministic, `compute_hex`
/// is 64 lowercase hex chars matching `compute`, and two different domain
/// separators give two different digests for the same fields.
pub fn check_digest_encoding(input: &ReceiptInput, domain_a: &str, domain_b: &str) {
    let asset = match &input.asset_issuer {
        None => Asset {
            code: input.asset_code.clone(),
            issuer: None,
        },
        Some(issuer) => Asset::new(input.asset_code.clone(), issuer.clone()),
    };
    let mut builder = ReceiptFieldsBuilder::default()
        .network_passphrase(input.network.clone())
        .tx_hash(input.tx_hash)
        .ledger(input.ledger)
        .seller(input.seller.clone())
        .payer(input.payer.clone())
        .amount_stroops(input.amount_stroops)
        .asset(asset);
    if let Some(memo) = &input.memo {
        builder = builder.memo(memo.clone());
    }
    if let Some(id) = &input.invoice_id {
        builder = builder.invoice_id(id.clone());
    }
    let fields = builder.build().expect("all required fields are set");

    let a = DomainSeparator::new(domain_a);
    let h1 = compute(&a, &fields);
    let h2 = compute(&a, &fields.clone());
    assert_eq!(h1, h2, "compute is not deterministic");

    let hex = compute_hex(&a, &fields);
    assert_eq!(hex.len(), 64);
    assert!(
        hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
        "hex is not lowercase: {hex}"
    );
    assert_eq!(hex, h1.to_hex());
    assert_eq!(
        hex,
        compute_hex(&a, &fields),
        "compute_hex is not deterministic"
    );

    if domain_a != domain_b {
        let other = compute(&DomainSeparator::new(domain_b), &fields);
        assert_ne!(h1, other, "domains {domain_a:?} and {domain_b:?} collide");
    }
}
