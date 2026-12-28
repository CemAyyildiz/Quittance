//! Canonical on-chain receipt digest tests (issue #1235).

mod common;

use common::AnchorHarness;
use quittance_receipt_hash::{
    AnchorError, ReceiptProofFields, DIGEST_LEN, MAX_FIELD_LEN, MAX_INVOICE_ID_LEN,
};
use sha2::{Digest, Sha256};
use soroban_sdk::testutils::{Address as _, Events, Ledger};
use soroban_sdk::xdr::ContractEventBody;
use soroban_sdk::{symbol_short, Address, BytesN, Env, String, Symbol, TryFromVal, Val};

const TESTNET: &str = "Test SDF Network ; September 2015";
const PUBLIC: &str = "Public Global Stellar Network ; September 2015";
const PINNED: &str = "45d16a23e4b9492ccd2d36951094398064db488e804d2e975f0222c4fdde8e31";
const INVOICE_ID: &str = "11111111-1111-1111-1111-111111111111";
const SAMPLE_SELLER: &str = "SellerA-PubKey-1234567890123456789012345678901234";
const SAMPLE_PAYER: &str = "PayerA-PubKey-123456789012345678901234567890123456";

fn set_testnet_network(env: &Env) {
    let id: [u8; 32] = Sha256::digest(TESTNET.as_bytes()).into();
    env.ledger().set_network_id(id);
}

fn sample_fields(env: &Env) -> ReceiptProofFields {
    ReceiptProofFields {
        network_passphrase: String::from_str(env, TESTNET),
        tx_hash: BytesN::from_array(env, &[0xab; 32]),
        ledger: 12_345,
        seller: String::from_str(env, SAMPLE_SELLER),
        payer: String::from_str(env, SAMPLE_PAYER),
        amount_stroops: 100_000_000,
        asset_code: String::from_str(env, "XLM"),
        asset_issuer: None,
        memo: Some(String::from_str(env, "Invoice INV-001")),
        invoice_id: Some(String::from_str(env, INVOICE_ID)),
    }
}

/// Sample fields whose seller is a real address, for `anchor_receipt`.
fn signing_fields(env: &Env, seller: &Address) -> ReceiptProofFields {
    ReceiptProofFields {
        seller: seller.to_string(),
        ..sample_fields(env)
    }
}

fn digest_of(h: &AnchorHarness, fields: &ReceiptProofFields) -> BytesN<32> {
    h.client().compute_receipt_digest(fields)
}

fn hex(digest: &BytesN<32>) -> std::string::String {
    let mut out = std::string::String::new();
    for byte in digest.to_array() {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

#[test]
fn pinned_sample_fields_produce_the_reference_digest() {
    let h = AnchorHarness::new(true);
    assert_eq!(hex(&digest_of(&h, &sample_fields(&h.env))), PINNED);
}

#[test]
fn every_individual_field_change_changes_the_digest() {
    let h = AnchorHarness::new(true);
    let base = sample_fields(&h.env);
    let base_digest = digest_of(&h, &base);

    let mut variants = std::vec::Vec::new();
    let mut f = base.clone();
    f.network_passphrase = String::from_str(&h.env, PUBLIC);
    variants.push(f);
    let mut f = base.clone();
    f.tx_hash = BytesN::from_array(&h.env, &[0xcd; 32]);
    variants.push(f);
    let mut f = base.clone();
    f.ledger += 1;
    variants.push(f);
    let mut f = base.clone();
    f.seller = String::from_str(&h.env, "SellerB");
    variants.push(f);
    let mut f = base.clone();
    f.payer = String::from_str(&h.env, "PayerB");
    variants.push(f);
    let mut f = base.clone();
    f.amount_stroops += 1;
    variants.push(f);
    let mut f = base.clone();
    f.asset_code = String::from_str(&h.env, "USDC");
    variants.push(f);
    let mut f = base.clone();
    f.asset_issuer = Some(String::from_str(&h.env, "GISSUER"));
    variants.push(f);
    let mut f = base.clone();
    f.memo = Some(String::from_str(&h.env, "different"));
    variants.push(f);
    let mut f = base.clone();
    f.invoice_id = Some(String::from_str(
        &h.env,
        "22222222-2222-2222-2222-222222222222",
    ));
    variants.push(f);

    for (index, variant) in variants.iter().enumerate() {
        assert_ne!(
            digest_of(&h, variant),
            base_digest,
            "variant {index} must change the digest"
        );
    }
}

#[test]
fn anchor_receipt_stores_the_recomputed_digest() {
    let h = AnchorHarness::new(true);
    set_testnet_network(&h.env);
    let seller = h.sellers[0].clone();
    let fields = signing_fields(&h.env, &seller);
    let expected = digest_of(&h, &fields);

    let returned = h
        .client()
        .anchor_receipt(&seller, &fields, &Some(expected.clone()));
    assert_eq!(returned, expected);
    assert_eq!(
        h.client()
            .get_anchor(&seller, &h.invoices[0])
            .unwrap()
            .digest,
        expected
    );
    assert_eq!(
        h.client()
            .try_anchor_receipt(&seller, &fields, &None)
            .unwrap_err()
            .unwrap(),
        AnchorError::AlreadyAnchored
    );
}

#[test]
fn seller_mismatch_is_rejected() {
    let h = AnchorHarness::new(true);
    set_testnet_network(&h.env);
    let signer = h.sellers[0].clone();
    let other = h.sellers[1].clone();
    let fields = signing_fields(&h.env, &other);

    assert_eq!(
        h.client()
            .try_anchor_receipt(&signer, &fields, &None)
            .unwrap_err()
            .unwrap(),
        AnchorError::SellerMismatch
    );
}

#[test]
fn network_mismatch_is_rejected() {
    let h = AnchorHarness::new(true);
    set_testnet_network(&h.env);
    let seller = h.sellers[0].clone();
    let mut fields = signing_fields(&h.env, &seller);
    fields.network_passphrase = String::from_str(&h.env, PUBLIC);

    assert_eq!(
        h.client()
            .try_anchor_receipt(&seller, &fields, &None)
            .unwrap_err()
            .unwrap(),
        AnchorError::NetworkMismatch
    );
}

#[test]
fn expected_digest_mismatch_is_rejected() {
    let h = AnchorHarness::new(true);
    set_testnet_network(&h.env);
    let seller = h.sellers[0].clone();
    let fields = signing_fields(&h.env, &seller);
    let wrong = BytesN::from_array(&h.env, &[0x00; 32]);

    assert_eq!(
        h.client()
            .try_anchor_receipt(&seller, &fields, &Some(wrong))
            .unwrap_err()
            .unwrap(),
        AnchorError::DigestMismatch
    );
    assert!(h.client().get_anchor(&seller, &h.invoices[0]).is_none());
}

#[test]
fn native_asset_has_an_absent_issuer() {
    let h = AnchorHarness::new(true);
    let mut native = sample_fields(&h.env);
    native.asset_issuer = None;
    let mut empty_issuer = sample_fields(&h.env);
    empty_issuer.asset_issuer = Some(String::from_str(&h.env, ""));
    let mut issued = sample_fields(&h.env);
    issued.asset_issuer = Some(String::from_str(&h.env, "GISSUER"));

    let native_digest = digest_of(&h, &native);
    assert_ne!(native_digest, digest_of(&h, &empty_issuer));
    assert_ne!(native_digest, digest_of(&h, &issued));
}

#[test]
fn absent_and_present_empty_memo_differ() {
    let h = AnchorHarness::new(true);
    let mut absent = sample_fields(&h.env);
    absent.memo = None;
    let mut empty = sample_fields(&h.env);
    empty.memo = Some(String::from_str(&h.env, ""));

    assert_ne!(digest_of(&h, &absent), digest_of(&h, &empty));
}

#[test]
fn amount_signed_64_bit_boundaries_are_supported() {
    let h = AnchorHarness::new(true);
    let mut minimum = sample_fields(&h.env);
    minimum.amount_stroops = i64::MIN;
    let mut maximum = sample_fields(&h.env);
    maximum.amount_stroops = i64::MAX;
    let mut zero = sample_fields(&h.env);
    zero.amount_stroops = 0;

    let min = digest_of(&h, &minimum);
    let max = digest_of(&h, &maximum);
    assert_ne!(min, max);
    assert_ne!(min, digest_of(&h, &zero));
    assert_ne!(max, digest_of(&h, &zero));
}

#[test]
fn oversized_strings_are_rejected_before_hashing() {
    let h = AnchorHarness::new(true);
    let big = "x".repeat(MAX_FIELD_LEN + 1);

    let mut fields = sample_fields(&h.env);
    fields.payer = String::from_str(&h.env, &big);
    assert_eq!(
        h.client()
            .try_compute_receipt_digest(&fields)
            .unwrap_err()
            .unwrap(),
        AnchorError::FieldTooLong
    );

    let mut fields = sample_fields(&h.env);
    fields.memo = Some(String::from_str(&h.env, &big));
    assert_eq!(
        h.client()
            .try_compute_receipt_digest(&fields)
            .unwrap_err()
            .unwrap(),
        AnchorError::FieldTooLong
    );

    let mut fields = sample_fields(&h.env);
    fields.asset_code = String::from_str(&h.env, &big);
    assert_eq!(
        h.client()
            .try_compute_receipt_digest(&fields)
            .unwrap_err()
            .unwrap(),
        AnchorError::FieldTooLong
    );
}

#[test]
fn an_over_long_invoice_id_is_rejected() {
    let h = AnchorHarness::new(true);
    let mut fields = sample_fields(&h.env);
    fields.invoice_id = Some(String::from_str(
        &h.env,
        &"i".repeat(MAX_INVOICE_ID_LEN + 1),
    ));
    assert_eq!(
        h.client()
            .try_compute_receipt_digest(&fields)
            .unwrap_err()
            .unwrap(),
        AnchorError::InvalidInvoiceId
    );
}

#[test]
fn a_missing_invoice_id_cannot_be_anchored() {
    let h = AnchorHarness::new(true);
    set_testnet_network(&h.env);
    let seller = h.sellers[0].clone();
    let mut fields = signing_fields(&h.env, &seller);
    fields.invoice_id = None;

    assert_eq!(
        h.client()
            .try_anchor_receipt(&seller, &fields, &None)
            .unwrap_err()
            .unwrap(),
        AnchorError::MissingInvoiceId
    );
}

#[test]
fn anchor_receipt_publishes_transaction_amount_and_asset() {
    let h = AnchorHarness::new(true);
    set_testnet_network(&h.env);
    let seller = h.sellers[0].clone();
    let fields = signing_fields(&h.env, &seller);
    h.client().anchor_receipt(&seller, &fields, &None);

    let events = h.env.events().all();
    assert_eq!(events.events().len(), 1);
    let event = events.events().last().unwrap();
    let ContractEventBody::V0(body) = &event.body;
    let topic: Symbol = Symbol::try_from_val(
        &h.env,
        &Val::try_from_val(&h.env, body.topics.first().unwrap()).unwrap(),
    )
    .unwrap();
    assert_eq!(topic, symbol_short!("receipt"));

    let data = Val::try_from_val(&h.env, &body.data).unwrap();
    let (invoice, digest, tx_hash, amount, asset_code, issuer): (
        String,
        BytesN<32>,
        BytesN<32>,
        i64,
        String,
        Option<String>,
    ) = TryFromVal::try_from_val(&h.env, &data).unwrap();
    assert_eq!(invoice, String::from_str(&h.env, INVOICE_ID));
    assert_eq!(digest, digest_of(&h, &fields));
    assert_eq!(tx_hash, BytesN::from_array(&h.env, &[0xab; 32]));
    assert_eq!(amount, 100_000_000);
    assert_eq!(asset_code, String::from_str(&h.env, "XLM"));
    assert_eq!(issuer, None);
}

#[test]
fn anchor_receipt_honours_pause_and_policy() {
    let h = AnchorHarness::new(true);
    set_testnet_network(&h.env);
    let seller = h.sellers[0].clone();
    let fields = signing_fields(&h.env, &seller);

    h.client().pause();
    assert_eq!(
        h.client()
            .try_anchor_receipt(&seller, &fields, &None)
            .unwrap_err()
            .unwrap(),
        AnchorError::Paused
    );
    h.client().unpause();

    let policy_admin = Address::generate(&h.env);
    let policy_id = h.env.register(
        seller_suspension_flag::SellerSuspensionFlag,
        (&policy_admin,),
    );
    h.client().set_policy(&Some(policy_id.clone()));
    seller_suspension_flag::SellerSuspensionFlagClient::new(&h.env, &policy_id).suspend(&seller);
    assert_eq!(
        h.client()
            .try_anchor_receipt(&seller, &fields, &None)
            .unwrap_err()
            .unwrap(),
        AnchorError::SellerNotAllowed
    );
}

#[test]
fn anchor_receipt_resource_cost_is_measurable() {
    let h = AnchorHarness::new(true);
    set_testnet_network(&h.env);
    let seller = h.sellers[0].clone();
    let fields = signing_fields(&h.env, &seller);
    h.client().anchor_receipt(&seller, &fields, &None);

    let resources = h.env.cost_estimate().resources();
    println!(
        "anchor_receipt cost: instructions={} mem_bytes={} disk_read_entries={} \
         memory_read_entries={} write_entries={} disk_read_bytes={} write_bytes={}",
        resources.instructions,
        resources.mem_bytes,
        resources.disk_read_entries,
        resources.memory_read_entries,
        resources.write_entries,
        resources.disk_read_bytes,
        resources.write_bytes
    );
    assert!(resources.instructions > 0);
    assert!(resources.mem_bytes > 0);
    assert_eq!(DIGEST_LEN, 32);
}
