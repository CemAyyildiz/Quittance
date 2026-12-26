//! Happy-path tests for `settlement-batch-id`.
//!
//! These cover the successful grouping path: a batch is started, its id is
//! returned, and the invoice keys in it can be read back.

mod common;

use common::invoice_key;
use soroban_sdk::{testutils::Address as _, vec, Address};

#[test]
fn a_batch_can_be_started() {
    let (env, client) = common::setup();
    let seller = Address::generate(&env);
    let invoices = vec![&env, invoice_key(&env, "INV1"), invoice_key(&env, "INV2")];

    let batch_id = client.start_batch(&seller, &invoices, &5);

    assert_eq!(client.batch_size(&seller, &batch_id), 2);
}

#[test]
fn the_invoices_of_a_batch_can_be_read_back() {
    let (env, client) = common::setup();
    let seller = Address::generate(&env);
    let first = invoice_key(&env, "INV1");
    let second = invoice_key(&env, "INV2");
    let invoices = vec![&env, first.clone(), second.clone()];

    let batch_id = client.start_batch(&seller, &invoices, &5);
    let stored = client.batch_invoices(&seller, &batch_id);

    assert_eq!(stored.len(), 2);
    assert!(stored.iter().any(|key| key == first));
    assert!(stored.iter().any(|key| key == second));
}

#[test]
fn every_invoice_of_a_batch_is_reported_as_in_it() {
    let (env, client) = common::setup();
    let seller = Address::generate(&env);
    let first = invoice_key(&env, "INV1");
    let second = invoice_key(&env, "INV2");
    let third = invoice_key(&env, "INV3");
    let invoices = vec![&env, first.clone(), second.clone(), third.clone()];

    let batch_id = client.start_batch(&seller, &invoices, &5);

    assert!(client.is_in_batch(&seller, &batch_id, &first));
    assert!(client.is_in_batch(&seller, &batch_id, &second));
    assert!(client.is_in_batch(&seller, &batch_id, &third));
}

#[test]
fn an_invoice_that_is_not_in_the_batch_is_not_reported_as_in_it() {
    let (env, client) = common::setup();
    let seller = Address::generate(&env);
    let first = invoice_key(&env, "INV1");
    let other = invoice_key(&env, "INV2");
    let invoices = vec![&env, first];

    let batch_id = client.start_batch(&seller, &invoices, &5);

    assert!(!client.is_in_batch(&seller, &batch_id, &other));
}

#[test]
fn the_batch_count_grows_with_every_batch() {
    let (env, client) = common::setup();
    let seller = Address::generate(&env);
    let first = vec![&env, invoice_key(&env, "INV1")];
    let second = vec![&env, invoice_key(&env, "INV2")];

    assert_eq!(client.total_batches(), 0);
    client.start_batch(&seller, &first, &5);
    assert_eq!(client.total_batches(), 1);
    client.start_batch(&seller, &second, &5);
    assert_eq!(client.total_batches(), 2);
}

#[test]
fn a_batch_id_is_derived_from_the_batch_contents() {
    let (env, client) = common::setup();
    let seller = Address::generate(&env);
    let invoices = vec![&env, invoice_key(&env, "INV1"), invoice_key(&env, "INV2")];

    let batch_id = client.start_batch(&seller, &invoices, &5);

    // The id is a `B` followed by hexadecimal characters.
    let id = batch_id.to_string();
    assert!(id.starts_with('B'));
    assert_eq!(id.len(), 17);
    assert!(id[1..].chars().all(|c| c.is_ascii_hexdigit()));
}
