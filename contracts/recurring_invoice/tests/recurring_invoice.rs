use recurring_invoice::ContractError;
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::token::TokenClient;

mod common;
use common::{approve, mint, propose, propose_and_accept, setup, AMOUNT, INTERVAL, START};

#[test]
fn on_schedule_charges_pull_one_period() {
    let s = setup();
    let id = propose_and_accept(&s, 3, 1);

    // First period is due at START.
    assert!(s.client.charge(&id));
    let sub = s.client.get_subscription(&id).unwrap();
    assert_eq!(sub.charges_made, 1);

    let token = TokenClient::new(&s.env, &s.token_id);
    assert_eq!(token.balance(&s.seller), AMOUNT);
    assert_eq!(token.balance(&s.payer), AMOUNT * 2);

    // Next period not due yet.
    s.env.ledger().set_timestamp(START + INTERVAL - 1);
    assert_eq!(s.client.try_charge(&id), Err(Ok(ContractError::NothingDue)));

    s.env.ledger().set_timestamp(START + INTERVAL);
    assert!(s.client.charge(&id));
    assert_eq!(token.balance(&s.seller), AMOUNT * 2);
}

#[test]
fn double_charge_in_same_ledger_is_rejected() {
    let s = setup();
    let id = propose_and_accept(&s, 3, 1);

    assert!(s.client.charge(&id));
    assert_eq!(s.client.try_charge(&id), Err(Ok(ContractError::NothingDue)));
    let sub = s.client.get_subscription(&id).unwrap();
    assert_eq!(sub.charges_made, 1);
}

#[test]
fn catch_up_limit_bounds_missed_periods() {
    let s = setup();
    let id = propose_and_accept(&s, 10, 2);

    // Six periods are due after a long outage; only the latest two can be
    // collected, one per call, and the older ones are skipped.
    s.env.ledger().set_timestamp(START + INTERVAL * 5);
    assert!(s.client.charge(&id));
    assert!(s.client.charge(&id));
    assert_eq!(s.client.try_charge(&id), Err(Ok(ContractError::NothingDue)));

    let sub = s.client.get_subscription(&id).unwrap();
    assert_eq!(sub.charges_made, 2);
    assert_eq!(sub.next_period, 6);
    let token = TokenClient::new(&s.env, &s.token_id);
    assert_eq!(token.balance(&s.seller), AMOUNT * 2);

    // The next period is chargeable once it is due.
    s.env.ledger().set_timestamp(START + INTERVAL * 6);
    assert!(s.client.charge(&id));
    assert_eq!(token.balance(&s.seller), AMOUNT * 3);
}

#[test]
fn backdated_first_due_is_rejected() {
    let s = setup();
    assert_eq!(
        s.client.try_propose(
            &s.seller,
            &s.payer,
            &s.token_id,
            &AMOUNT,
            &INTERVAL,
            &(START - INTERVAL),
            &3,
            &1,
        ),
        Err(Ok(ContractError::InvalidFirstDue))
    );
}

#[test]
fn max_charges_exhaustion_stops_further_charges() {
    let s = setup();
    let id = propose_and_accept(&s, 2, 1);

    assert!(s.client.charge(&id));
    s.env.ledger().set_timestamp(START + INTERVAL);
    assert!(s.client.charge(&id));

    s.env.ledger().set_timestamp(START + INTERVAL * 10);
    assert_eq!(
        s.client.try_charge(&id),
        Err(Ok(ContractError::MaxChargesReached))
    );
    let token = TokenClient::new(&s.env, &s.token_id);
    assert_eq!(token.balance(&s.seller), AMOUNT * 2);
}

#[test]
fn cancel_by_payer_and_seller_stops_charges() {
    let s = setup();
    let id = propose_and_accept(&s, 3, 1);
    s.client.cancel(&s.payer, &id);
    assert_eq!(s.client.try_charge(&id), Err(Ok(ContractError::NotActive)));
    // Idempotent repeat cancel.
    s.client.cancel(&s.payer, &id);

    let id2 = propose_and_accept(&s, 3, 1);
    s.client.cancel(&s.seller, &id2);
    assert_eq!(s.client.try_charge(&id2), Err(Ok(ContractError::NotActive)));

    // A stranger cannot cancel.
    let stranger = soroban_sdk::Address::generate(&s.env);
    let id3 = propose_and_accept(&s, 3, 1);
    assert_eq!(
        s.client.try_cancel(&stranger, &id3),
        Err(Ok(ContractError::Unauthorized))
    );
}

#[test]
fn cancel_in_same_ledger_as_due_charge_blocks_charge() {
    let s = setup();
    let id = propose_and_accept(&s, 3, 1);
    s.client.cancel(&s.seller, &id);
    assert_eq!(s.client.try_charge(&id), Err(Ok(ContractError::NotActive)));
    let token = TokenClient::new(&s.env, &s.token_id);
    assert_eq!(token.balance(&s.seller), 0);
}

#[test]
fn insufficient_allowance_leaves_state_and_publishes_failure() {
    let s = setup();
    let id = propose(&s, 3, 1);
    mint(&s, &s.payer, AMOUNT * 3);
    approve(&s, AMOUNT, 10_000);
    s.client.accept(&s.payer, &id);

    // Revoke allowance to zero, then the next charge must fail cleanly.
    let token = TokenClient::new(&s.env, &s.token_id);
    token.approve(&s.payer, &s.contract_id, &0, &10_000);
    assert!(!s.client.charge(&id));
    let sub = s.client.get_subscription(&id).unwrap();
    assert_eq!(sub.charges_made, 0);
    assert_eq!(token.balance(&s.seller), 0);
}

#[test]
fn allowance_expiring_between_charges_fails_without_trap() {
    let s = setup();
    let id = propose(&s, 3, 1);
    mint(&s, &s.payer, AMOUNT * 3);
    // Allowance expires at ledger 100.
    approve(&s, AMOUNT * 3, 100);
    s.client.accept(&s.payer, &id);
    assert!(s.client.charge(&id));

    s.env.ledger().set_sequence_number(200);
    s.env.ledger().set_timestamp(START + INTERVAL);
    assert!(!s.client.charge(&id));
    let sub = s.client.get_subscription(&id).unwrap();
    assert_eq!(sub.charges_made, 1);
}

#[test]
fn accept_requires_sufficient_allowance() {
    let s = setup();
    let id = propose(&s, 3, 1);
    mint(&s, &s.payer, AMOUNT * 3);
    assert_eq!(
        s.client.try_accept(&s.payer, &id),
        Err(Ok(ContractError::AllowanceTooLow))
    );
    approve(&s, AMOUNT, 10_000);
    s.client.accept(&s.payer, &id);
    assert_eq!(
        s.client.try_accept(&s.payer, &id),
        Err(Ok(ContractError::NotPending))
    );
}

#[test]
fn zero_interval_and_far_future_anchor_edge_cases() {
    let s = setup();
    assert_eq!(
        s.client.try_propose(
            &s.seller,
            &s.payer,
            &s.token_id,
            &AMOUNT,
            &0,
            &START,
            &3,
            &1,
        ),
        Err(Ok(ContractError::InvalidInterval))
    );

    let id = propose(&s, 3, 1);
    mint(&s, &s.payer, AMOUNT * 3);
    approve(&s, AMOUNT * 3, 10_000);
    s.client.accept(&s.payer, &id);

    // Advance far into the future; one period is still pulled per call.
    s.env.ledger().set_timestamp(START + INTERVAL * 1000);
    assert!(s.client.charge(&id));

    // Far-future anchor: nothing is due.
    let far = START + INTERVAL * 2000;
    let id2 = s.client.propose(
        &s.seller,
        &s.payer,
        &s.token_id,
        &AMOUNT,
        &INTERVAL,
        &far,
        &3,
        &1,
    );
    approve(&s, AMOUNT * 3, 10_000);
    s.client.accept(&s.payer, &id2);
    assert_eq!(
        s.client.try_charge(&id2),
        Err(Ok(ContractError::NothingDue))
    );
}
