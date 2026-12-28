mod common;

use common::{evidence, record, register, setup};
use dispute_flag::Error;
use soroban_sdk::testutils::Ledger as _;

#[test]
fn inclusive_deadline_allows_flag_at_exact_last_second() {
    let h = setup();
    record(&h, 900, 100);
    h.env.ledger().set_timestamp(1_000);
    let client = h.client();
    assert!(client.flag_dispute(&h.invoice_key, &h.payer, &evidence(&h.env, 1)));
    assert!(!client.is_finalizable(&h.invoice_key));
}

#[test]
fn one_second_late_cannot_flag() {
    let h = setup();
    record(&h, 900, 100);
    h.env.ledger().set_timestamp(1_001);
    let client = h.client();
    assert_eq!(
        client.try_flag_dispute(&h.invoice_key, &h.payer, &evidence(&h.env, 2)),
        Err(Ok(Error::WindowClosed))
    );
    assert!(client.is_finalizable(&h.invoice_key));
}

#[test]
fn zero_and_overflowing_windows_are_rejected() {
    let h = setup();
    h.env.mock_all_auths();
    let client = h.client();
    assert_eq!(
        client.try_register_invoice(&h.escrow, &h.invoice_key, &1_000, &0),
        Err(Ok(Error::InvalidWindow))
    );
    assert_eq!(
        client.try_register_invoice(&h.escrow, &h.invoice_key, &1_000, &u64::MAX),
        Err(Ok(Error::InvalidWindow))
    );
    assert!(!client.is_finalizable(&h.invoice_key));
}

#[test]
fn payment_at_current_ledger_second_is_valid() {
    let h = setup();
    record(&h, 1_000, 1);
    let client = h.client();
    assert!(client.flag_dispute(&h.invoice_key, &h.payer, &evidence(&h.env, 3)));
}

#[test]
fn duplicate_registration_is_rejected_and_future_payment_is_rejected() {
    let h = setup();
    h.env.mock_all_auths();
    let client = h.client();
    assert_eq!(
        client.try_register_invoice(&h.escrow, &h.invoice_key, &1_001, &10),
        Err(Ok(Error::FuturePayment))
    );
    register(&h, &h.invoice_key, 1_000, 10);
    assert_eq!(
        client.try_register_invoice(&h.escrow, &h.invoice_key, &1_000, &10),
        Err(Ok(Error::AlreadyRecorded))
    );
}

#[test]
fn dispute_timeout_after_maximum_duration() {
    let h = setup();
    record(&h, 1_000, 10);
    h.env.ledger().set_timestamp(1_005);
    let client = h.client();
    client.flag_dispute(&h.invoice_key, &h.payer, &evidence(&h.env, 4));
    assert_eq!(
        client.dispute_timeout(&h.invoice_key),
        Some(1_005 + dispute_flag::MAX_DISPUTE_DURATION)
    );
    h.env
        .ledger()
        .set_timestamp(1_005 + dispute_flag::MAX_DISPUTE_DURATION);
    assert!(!client.is_dispute_timed_out(&h.invoice_key));
    h.env
        .ledger()
        .set_timestamp(1_005 + dispute_flag::MAX_DISPUTE_DURATION + 1);
    assert!(client.is_dispute_timed_out(&h.invoice_key));
}
