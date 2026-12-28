//! Stability tests: identical inputs always yield identical hashes.

use quittance_receipt_hash::{
    compute, Asset, DomainSeparator, ReceiptFields, ReceiptFieldsBuilder, RECEIPT_DIGEST_SCHEME,
};

const PASSPHRASE_TESTNET: &str = "Test SDF Network ; September 2015";
const SELLER: &str = "SellerA-PubKey-1234567890123456789012345678901234";
const PAYER: &str = "PayerA-PubKey-123456789012345678901234567890123456";
const MEMO: &str = "Invoice INV-001";
const INVOICE_ID: &str = "11111111-1111-1111-1111-111111111111";

// IMPORTANT: the inputs of `sample_fields()` MUST stay byte-identical to
// the inputs of `examples/canonical_sample.rs::main`. The latter is the
// public regeneration entry point for the pinned hash below. If you edit
// either copy, edit the other as well and re-freeze the pinned vector by
// running `cargo run --example canonical_sample` and updating the expected
// hex in `pinned_canonical_sample_hash`.
fn sample_fields() -> ReceiptFields {
    ReceiptFieldsBuilder::default()
        .network_passphrase(PASSPHRASE_TESTNET)
        .tx_hash([0xab; 32])
        .ledger(12_345)
        .seller(SELLER)
        .payer(PAYER)
        .amount_stroops(100_000_000) // 10 XLM
        .asset(Asset::native())
        .memo(MEMO)
        .invoice_id(INVOICE_ID)
        .build()
        .expect("sample fields are complete")
}

#[test]
fn same_inputs_yield_identical_hash() {
    let domain = DomainSeparator::quittance_v1();
    let a = compute(&domain, &sample_fields());
    let b = compute(&domain, &sample_fields());
    assert_eq!(a, b);
}

#[test]
fn repeated_compute_matches_each_call() {
    let domain = DomainSeparator::quittance_v1();
    let first = compute(&domain, &sample_fields()).to_hex();
    for iteration in 0..10 {
        let got = compute(&domain, &sample_fields()).to_hex();
        assert_eq!(first, got, "iteration {iteration} drifted");
    }
}

#[test]
fn hash_is_32_bytes() {
    let domain = DomainSeparator::quittance_v1();
    let h = compute(&domain, &sample_fields());
    assert_eq!(h.as_bytes().len(), 32);
}

#[test]
fn hex_is_64_lowercase_hex_chars() {
    let domain = DomainSeparator::quittance_v1();
    let hex = compute(&domain, &sample_fields()).to_hex();
    assert_eq!(hex.len(), 64);
    for c in hex.chars() {
        assert!(
            matches!(c, '0'..='9' | 'a'..='f'),
            "non lowercase-hex char: {c:?}"
        );
    }
}

#[test]
fn display_matches_to_hex() {
    let domain = DomainSeparator::quittance_v1();
    let h = compute(&domain, &sample_fields());
    assert_eq!(format!("{}", h), h.to_hex());
}

/// Pinned regression vector.
///
/// The exact hash of `sample_fields()` under the default
/// `DomainSeparator::quittance_v1()`. If this hash ever changes, the SHA-256
/// preimage encoding has drifted: every byte of the readme spec must be
/// re-confirmed and the changelog must explain why. Re-derive this hex by
/// running `cargo run --example canonical_sample`.
#[test]
fn pinned_canonical_sample_hash() {
    let domain = DomainSeparator::quittance_v1();
    let hex = compute(&domain, &sample_fields()).to_hex();
    assert_eq!(
        hex,
        "45d16a23e4b9492ccd2d36951094398064db488e804d2e975f0222c4fdde8e31"
    );
}

#[test]
fn builders_and_direct_construction_have_same_hash() {
    let domain = DomainSeparator::quittance_v1();
    let via_builder = compute(&domain, &sample_fields());

    let direct = ReceiptFields {
        network_passphrase: PASSPHRASE_TESTNET.to_string(),
        tx_hash: [0xab; 32],
        ledger: 12_345,
        seller: SELLER.to_string(),
        payer: PAYER.to_string(),
        amount_stroops: 100_000_000,
        asset: Asset::native(),
        memo: Some(MEMO.to_string()),
        invoice_id: Some(INVOICE_ID.to_string()),
    };
    let via_direct = compute(&domain, &direct);
    assert_eq!(via_builder, via_direct);
}

/// Shared cross-language vectors (issue #1263): the same
/// fixtures/receipt-digest.json the backend and frontend tests consume.
/// Parsed with a deliberately tiny extractor so the crate needs no JSON
/// dependency; the fixture format is controlled and covered by the
/// assertions below (a malformed edit fails loudly, never silently skips).
const RECEIPT_DIGEST_FIXTURE: &str = include_str!("../../../fixtures/receipt-digest.json");

fn fixture_string(chunk: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\":");
    let rest = chunk.split(&needle).nth(1)?.trim_start();
    if rest.starts_with("null") {
        return None;
    }
    let rest = rest.strip_prefix('"').expect("fixture string value");
    // Fixture values contain no escapes.
    let end = rest.find('"').expect("fixture string terminator");
    Some(rest[..end].to_string())
}

fn fixture_required_string(chunk: &str, key: &str) -> String {
    fixture_string(chunk, key).unwrap_or_else(|| panic!("fixture field {key} is required"))
}

fn fixture_ledger(chunk: &str) -> u32 {
    let rest = chunk
        .split("\"ledger\":")
        .nth(1)
        .expect("fixture ledger")
        .trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().expect("fixture ledger is a u32")
}

fn fixture_tx_hash(chunk: &str) -> [u8; 32] {
    let hex = fixture_required_string(chunk, "paymentTxHash");
    assert_eq!(hex.len(), 64, "fixture paymentTxHash must be 64 hex chars");
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).expect("fixture tx hash hex");
    }
    out
}

#[test]
fn shared_fixture_vectors_match() {
    assert!(
        RECEIPT_DIGEST_FIXTURE.contains(&format!("\"scheme\": \"{RECEIPT_DIGEST_SCHEME}\"")),
        "fixture scheme must be {RECEIPT_DIGEST_SCHEME}"
    );
    let domain = DomainSeparator::quittance_v1();
    let mut cases = 0;
    for chunk in RECEIPT_DIGEST_FIXTURE.split("\"name\":").skip(1) {
        cases += 1;
        let name = fixture_required_string(&format!("\"name\":{chunk}"), "name");
        let asset_code = fixture_required_string(chunk, "assetCode");
        let asset = match fixture_string(chunk, "assetIssuer") {
            Some(issuer) => Asset::new(asset_code, issuer),
            None => {
                assert_eq!(asset_code, "XLM", "case {name}: only XLM has no issuer");
                Asset::native()
            }
        };
        let fields = ReceiptFields {
            network_passphrase: fixture_required_string(chunk, "networkPassphrase"),
            tx_hash: fixture_tx_hash(chunk),
            ledger: fixture_ledger(chunk),
            seller: fixture_required_string(chunk, "sellerPublicKey"),
            payer: fixture_required_string(chunk, "payerPublicKey"),
            amount_stroops: fixture_required_string(chunk, "amountStroops")
                .parse()
                .expect("fixture amountStroops is an i64"),
            asset,
            memo: fixture_string(chunk, "memo"),
            invoice_id: fixture_string(chunk, "invoiceId"),
        };
        assert_eq!(
            compute(&domain, &fields).to_hex(),
            fixture_required_string(chunk, "expectedHex"),
            "shared fixture case {name} drifted"
        );
    }
    assert_eq!(
        cases, 4,
        "shared fixture case count changed; update all consumers"
    );
}
