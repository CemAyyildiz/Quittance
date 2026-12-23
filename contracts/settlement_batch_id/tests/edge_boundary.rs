//! Edge and boundary-case tests for `settlement-batch-id`.

mod common;

use common::invoice_key;
use settlement_batch_id::{sorted, BatchError, MAX_BATCH_SIZE};
use soroban_sdk::{vec, Address, BytesN, Symbol};

#[test]
fn a_single_invoice_batch_is_allowed() {
    let (env, client) = common::setup();
    let seller = Address::generate(&env);
    let invoices = vec![&env, invoice_key(&env, "INV1")];

    let batch_id = client.start_batch(&seller, &invoices, &1);

    assert_eq!(client.batch_size(&seller, &batch_id), 1);
}

#[test]
fn a_batch_filled_exactly_to_its_cap_is_allowed() {
    let (env, client) = common::setup();
    let seller = <soroban_sdk::Address as soroban_sdk::testutils::Address>::generate(&env);
    let invoices = vec![
        &env,
        invoice_key(&env, "INV1"),
        invoice_key(&env, "INV2"),
        invoice_key(&env, "INV3"),
    ];

    let batch_id = client.start_batch(&seller, &invoices, &3);

    assert_eq!(client.batch_size(&seller, &batch_id), 3);
}

#[test]
fn the_largest_supported_batch_is_allowed() {
    let (env, client) = common::setup();
    let seller = Address::generate(&env);
    let mut invoices = soroban_sdk::Vec::new(&env);
    for index in 0..MAX_BATCH_SIZE {
        invoices.push_back(invoice_key(&env, &format!("INV{index}")));
    }

    let batch_id = client.start_batch(&seller, &invoices, &MAX_BATCH_SIZE);

    assert_eq!(client.batch_size(&seller, &batch_id), MAX_BATCH_SIZE);
}

#[test]
fn a_max_size_above_the_supported_limit_is_rejected() {
    let (env, client) = common::setup();
    let seller = Address::generate(&env);
    let invoices = vec![&env, invoice_key(&env, "INV1")];

    assert_eq!(
        client.try_start_batch(&seller, &invoices, &(MAX_BATCH_SIZE + 1)),
        Err(Ok(BatchError::MaxSizeTooLarge))
    );
}

#[test]
fn the_max_size_limit_is_ten() {
    assert_eq!(MAX_BATCH_SIZE, 10);
}

#[test]
fn an_unknown_batch_reports_no_invoices() {
    let (env, client) = common::setup();
    let seller = <soroban_sdk::Address as soroban_sdk::testutils::Address>::generate(&env);
    let unknown = Symbol::new(&env, "B0b0b0b0b0b0b0b0");

    assert_eq!(client.batch_size(&seller, &unknown), 0);
    assert_eq!(client.batch_invoices(&seller, &unknown).len(), 0);
    assert!(!client.is_in_batch(&seller, &unknown, &invoice_key(&env, "INV1")));
}

#[test]
fn keys_are_sorted_by_raw_unsigned_bytes() {
    let env = soroban_sdk::Env::default();
    let low = BytesN::from_array(&env, &[0x01; 32]);
    let high = BytesN::from_array(&env, &[0xff; 32]);
    let ordered = sorted(&[high.clone(), low.clone()]);
    assert_eq!(ordered.len(), 2);
    assert_eq!(ordered[0].to_array(), low.to_array());
    assert_eq!(ordered[1].to_array(), high.to_array());
}
