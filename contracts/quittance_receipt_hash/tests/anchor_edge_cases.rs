//! Invoice-id edge cases for the anchor contract (issue #1277).
//!
//! The contract does not validate invoice ids: the backend only asks a wallet
//! to sign for an invoice it knows. These tests pin the current behaviour,
//! which the README records under "Known limitations".

mod common;

use common::{digest, AnchorHarness};
use quittance_receipt_hash::DIGEST_LEN;
use soroban_sdk::String;

#[test]
fn empty_invoice_id_is_accepted_and_write_once() {
    let h = AnchorHarness::new(true);
    let empty = String::from_str(&h.env, "");
    let d = digest(&h.env, 0xab, DIGEST_LEN);

    h.client().anchor(&h.sellers[0], &empty, &d);

    assert_eq!(
        h.client()
            .get_anchor(&h.sellers[0], &empty)
            .unwrap()
            .invoice_id,
        empty
    );
    assert!(h.client().try_anchor(&h.sellers[0], &empty, &d).is_err());
    // Still per seller.
    assert!(h.client().get_anchor(&h.sellers[1], &empty).is_none());
}

/// Longest invoice id (in bytes) whose `(seller, invoice_id)` storage key fits
/// the network's 250-byte contract-data key limit. Quittance invoice ids are
/// 36-byte UUIDs, well inside it.
const MAX_INVOICE_ID_LEN: usize = 128;

#[test]
fn longest_fitting_invoice_id_is_accepted_and_distinct_from_its_prefix() {
    let h = AnchorHarness::new(true);
    let text = "x".repeat(MAX_INVOICE_ID_LEN);
    let long = String::from_str(&h.env, &text);
    let prefix = String::from_str(&h.env, &text[..MAX_INVOICE_ID_LEN - 1]);

    h.client()
        .anchor(&h.sellers[0], &long, &digest(&h.env, 0xab, DIGEST_LEN));

    assert_eq!(
        h.client()
            .get_anchor(&h.sellers[0], &long)
            .unwrap()
            .invoice_id,
        long
    );
    assert!(h.client().get_anchor(&h.sellers[0], &prefix).is_none());

    h.client()
        .anchor(&h.sellers[0], &prefix, &digest(&h.env, 0xcd, DIGEST_LEN));
    assert_eq!(
        h.client()
            .get_anchor(&h.sellers[0], &long)
            .unwrap()
            .digest
            .to_array(),
        [0xab; DIGEST_LEN]
    );
}

/// Known limitation (README): an id one byte longer, or a 1024-byte id, makes
/// the storage key exceed the network's contract-data key size limit, so the
/// invocation exceeds the network resource limits (`Error(Budget,
/// ExceededLimit)`) instead of returning an `AnchorError`. On the network the
/// transaction fails and nothing is committed. testutils enforces the limits
/// by panicking *after* the invocation ran, so its in-memory ledger is not
/// representative of what would persist and is not asserted here.
#[test]
fn invoice_id_over_the_key_limit_exceeds_network_limits() {
    for len in [MAX_INVOICE_ID_LEN + 1, 1024] {
        let h = AnchorHarness::new(true);
        let id = String::from_str(&h.env, &"x".repeat(len));
        let d = digest(&h.env, 0xab, DIGEST_LEN);

        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            h.client().try_anchor(&h.sellers[0], &id, &d)
        }));

        let panic = res.expect_err("expected the resource-limit check to abort");
        let message = panic
            .downcast_ref::<std::string::String>()
            .map(|s| s.as_str())
            .or_else(|| panic.downcast_ref::<&str>().copied())
            .unwrap_or_default();
        assert!(
            message.contains("resource limits") && message.contains("contract data key"),
            "len {len}: unexpected abort: {message}"
        );
    }
}
