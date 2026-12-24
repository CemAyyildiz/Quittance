//! Invoice-id edge cases for the anchor contract.
//!
//! Empty ids and ids longer than `MAX_INVOICE_ID_LEN` are rejected with
//! `AnchorError::InvalidInvoiceId` and write nothing.

mod common;

use common::{digest, AnchorHarness};
use quittance_receipt_hash::{AnchorError, DIGEST_LEN, MAX_INVOICE_ID_LEN};
use soroban_sdk::String;

#[test]
fn empty_invoice_id_is_rejected_without_writing() {
    let h = AnchorHarness::new(true);
    let empty = String::from_str(&h.env, "");
    let d = digest(&h.env, 0xab, DIGEST_LEN);

    assert_eq!(
        h.client()
            .try_anchor(&h.sellers[0], &empty, &d)
            .unwrap_err()
            .unwrap(),
        AnchorError::InvalidInvoiceId
    );
    assert!(h.snapshot().iter().all(Option::is_none));
    assert_eq!(h.client().anchor_count(&h.sellers[0]), 0);
    assert!(h.client().get_anchor(&h.sellers[0], &empty).is_none());
}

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

/// An id one byte over the bound, and a 256-byte id (the issue's edge case),
/// are rejected with `InvalidInvoiceId` and write nothing. No resource-limit
/// abort is reached because validation runs before storage is touched.
#[test]
fn invoice_id_over_the_bound_is_rejected_with_an_error() {
    for len in [MAX_INVOICE_ID_LEN + 1, 256, 1024] {
        let h = AnchorHarness::new(true);
        let id = String::from_str(&h.env, &"x".repeat(len));
        let d = digest(&h.env, 0xab, DIGEST_LEN);

        assert_eq!(
            h.client()
                .try_anchor(&h.sellers[0], &id, &d)
                .unwrap_err()
                .unwrap(),
            AnchorError::InvalidInvoiceId,
            "len {len}"
        );
        assert_eq!(h.client().anchor_count(&h.sellers[0]), 0);
        assert!(h.client().get_anchor(&h.sellers[0], &id).is_none());
    }
}
