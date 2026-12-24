//! Authorization tests without `mock_all_auths` (issue #1277).
//!
//! Each test states exactly which address authorizes which invocation, so a
//! regression that drops or widens `require_auth` fails here.

mod common;

use common::{digest, AnchorHarness};
use quittance_receipt_hash::DIGEST_LEN;
use soroban_sdk::testutils::{AuthorizedFunction, AuthorizedInvocation, MockAuth, MockAuthInvoke};
use soroban_sdk::{Address, Bytes, IntoVal, String, Symbol};

/// `MockAuth` entry: `who` authorizes `anchor(seller, invoice_id, digest)`.
fn anchor_auth<'a>(
    h: &'a AnchorHarness,
    seller: &Address,
    invoice_id: &String,
    digest: &Bytes,
) -> MockAuthInvoke<'a> {
    MockAuthInvoke {
        contract: &h.contract_id,
        fn_name: "anchor",
        args: (seller.clone(), invoice_id.clone(), digest.clone()).into_val(&h.env),
        sub_invokes: &[],
    }
}

#[test]
fn anchor_without_any_auth_fails_and_writes_nothing() {
    let h = AnchorHarness::new(false);
    let d = digest(&h.env, 0xab, DIGEST_LEN);

    let res = h.client().try_anchor(&h.sellers[0], &h.invoices[0], &d);

    assert!(res.is_err(), "anchor must require the seller's auth");
    assert!(h.snapshot().iter().all(Option::is_none));
}

#[test]
fn anchor_authorized_by_a_different_address_fails() {
    let h = AnchorHarness::new(false);
    let (seller, other) = (&h.sellers[0], &h.sellers[1]);
    let d = digest(&h.env, 0xab, DIGEST_LEN);
    let invoke = anchor_auth(&h, seller, &h.invoices[0], &d);

    // `other` signs the exact same invocation, but `seller` is who must auth.
    let res = h
        .client()
        .mock_auths(&[MockAuth {
            address: other,
            invoke: &invoke,
        }])
        .try_anchor(seller, &h.invoices[0], &d);

    assert!(res.is_err());
    assert!(h.snapshot().iter().all(Option::is_none));
}

#[test]
fn seller_auth_for_different_args_fails() {
    let h = AnchorHarness::new(false);
    let seller = &h.sellers[0];
    let signed = digest(&h.env, 0xab, DIGEST_LEN);
    let submitted = digest(&h.env, 0xcd, DIGEST_LEN);
    let invoke = anchor_auth(&h, seller, &h.invoices[0], &signed);

    // The seller signed one digest; a relayer submits another.
    let res = h
        .client()
        .mock_auths(&[MockAuth {
            address: seller,
            invoke: &invoke,
        }])
        .try_anchor(seller, &h.invoices[0], &submitted);

    assert!(res.is_err());
    assert!(h.snapshot().iter().all(Option::is_none));
}

#[test]
fn seller_exact_auth_succeeds_with_the_expected_auth_tree() {
    let h = AnchorHarness::new(false);
    let seller = &h.sellers[0];
    let invoice = &h.invoices[0];
    let d = digest(&h.env, 0xab, DIGEST_LEN);
    let invoke = anchor_auth(&h, seller, invoice, &d);

    h.client()
        .mock_auths(&[MockAuth {
            address: seller,
            invoke: &invoke,
        }])
        .anchor(seller, invoice, &d);

    assert_eq!(
        h.env.auths(),
        std::vec![(
            seller.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    h.contract_id.clone(),
                    Symbol::new(&h.env, "anchor"),
                    (seller.clone(), invoice.clone(), d.clone()).into_val(&h.env),
                )),
                sub_invocations: std::vec![],
            }
        )]
    );
    assert!(h.stored(0, 0).is_some());
}

#[test]
fn get_anchor_needs_no_auth() {
    let h = AnchorHarness::new(false);
    let seller = &h.sellers[0];
    let invoice = &h.invoices[0];
    let d = digest(&h.env, 0xab, DIGEST_LEN);
    let invoke = anchor_auth(&h, seller, invoice, &d);
    h.client()
        .mock_auths(&[MockAuth {
            address: seller,
            invoke: &invoke,
        }])
        .anchor(seller, invoice, &d);

    // Hit and miss both succeed with no auth configured at all.
    assert!(h.client().get_anchor(seller, invoice).is_some());
    assert!(h.env.auths().is_empty());
    assert!(h.client().get_anchor(&h.sellers[1], invoice).is_none());
    assert!(h.env.auths().is_empty());
}
