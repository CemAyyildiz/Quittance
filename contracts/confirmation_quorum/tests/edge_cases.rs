mod common;

use common::{action, setup_two_of_three};
use confirmation_quorum::{ActionKind, Error};
use soroban_sdk::{testutils::Address as _, vec, Address, Env};

#[test]
fn an_unknown_action_has_no_confirmations() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, _first, _second, _third) = setup_two_of_three(&env);
    let unknown = action(&env, 9, ActionKind::Release, 999);

    assert_eq!(client.confirmation_count(&unknown), 0);
    assert!(!client.is_confirmed(&unknown));
    assert_eq!(client.confirmations_needed(&unknown), 2);
}

#[test]
fn action_kind_amount_and_invoice_key_are_part_of_the_identity() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, second, _third) = setup_two_of_three(&env);
    let release = action(&env, 1, ActionKind::Release, 100);
    let refund = action(&env, 1, ActionKind::Refund, 100);
    let other_amount = action(&env, 1, ActionKind::Release, 101);
    let other_invoice = action(&env, 2, ActionKind::Release, 100);

    client.confirm(&first, &release);
    client.confirm(&second, &release);
    assert!(client.is_confirmed(&release));

    assert!(!client.is_confirmed(&refund));
    assert!(!client.is_confirmed(&other_amount));
    assert!(!client.is_confirmed(&other_invoice));
    assert_eq!(client.confirmation_count(&refund), 0);
    assert_eq!(client.confirmation_count(&other_amount), 0);
    assert_eq!(client.confirmation_count(&other_invoice), 0);
}

#[test]
fn raising_the_threshold_after_confirmations_makes_the_action_unconfirmed() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, first, second, _third) = setup_two_of_three(&env);
    let action = action(&env, 3, ActionKind::Release, 1_000);

    client.confirm(&first, &action);
    client.confirm(&second, &action);
    assert!(client.is_confirmed(&action));

    client.set_threshold(&admin, &3);
    assert!(!client.is_confirmed(&action));
    assert_eq!(client.confirmation_count(&action), 2);
    assert_eq!(client.confirmations_needed(&action), 1);

    client.set_threshold(&admin, &2);
    assert!(client.is_confirmed(&action));
}

#[test]
fn the_stored_threshold_is_inclusive() {
    let env = Env::default();
    env.mock_all_auths();
    let client = common::deploy(&env);
    let admin = Address::generate(&env);
    let first = Address::generate(&env);
    let second = Address::generate(&env);
    let action = action(&env, 4, ActionKind::Release, 42);

    client.initialize(&admin, &vec![&env, first.clone(), second.clone()], &2);
    client.confirm(&first, &action);
    assert!(!client.is_confirmed(&action));
    assert_eq!(client.confirmations_needed(&action), 1);

    client.confirm(&second, &action);
    assert!(client.is_confirmed(&action));
    assert_eq!(client.confirmations_needed(&action), 0);
}

#[test]
fn the_administrator_can_also_be_an_observer() {
    let env = Env::default();
    env.mock_all_auths();
    let client = common::deploy(&env);
    let admin = Address::generate(&env);
    let observer = Address::generate(&env);
    let action = action(&env, 5, ActionKind::Refund, 77);

    client.initialize(&admin, &vec![&env, admin.clone(), observer.clone()], &2);
    assert!(client.is_observer(&admin));

    client.confirm(&admin, &action);
    client.confirm(&observer, &action);
    assert!(client.is_confirmed(&action));
    assert_eq!(client.admin(), Some(admin));
}

#[test]
fn an_uninitialized_quorum_has_no_state() {
    let env = Env::default();
    env.mock_all_auths();
    let client = common::deploy(&env);
    let action = action(&env, 6, ActionKind::Release, 1);

    assert_eq!(client.observer_count(), 0);
    assert_eq!(client.observers(), vec![&env]);
    assert_eq!(client.admin(), None);
    assert_eq!(client.threshold(), 0);
    assert_eq!(client.confirmation_count(&action), 0);
    assert!(!client.is_confirmed(&action));
}

#[test]
fn a_non_positive_action_amount_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, _second, _third) = setup_two_of_three(&env);
    let zero = action(&env, 7, ActionKind::Release, 0);
    let negative = action(&env, 7, ActionKind::Release, -1);

    assert_eq!(
        client.try_confirm(&first, &zero).unwrap_err().unwrap(),
        Error::InvalidAmount
    );
    assert_eq!(
        client.try_confirm(&first, &negative).unwrap_err().unwrap(),
        Error::InvalidAmount
    );
    assert_eq!(client.confirmation_count(&zero), 0);
}
