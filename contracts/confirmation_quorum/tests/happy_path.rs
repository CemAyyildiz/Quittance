mod common;

use common::{action, setup_two_of_three};
use confirmation_quorum::ActionKind;
use soroban_sdk::{testutils::Address as _, vec, Address, Env};

#[test]
fn two_of_three_observers_reach_the_stored_threshold() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, second, _third) = setup_two_of_three(&env);
    let action = action(&env, 1, ActionKind::Release, 1_000);

    client.confirm(&first, &action);
    assert!(!client.is_confirmed(&action));
    assert_eq!(client.confirmation_count(&action), 1);
    assert_eq!(client.confirmations_needed(&action), 1);

    client.confirm(&second, &action);
    assert!(client.is_confirmed(&action));
    assert_eq!(client.confirmation_count(&action), 2);
    assert_eq!(client.confirmations_needed(&action), 0);
    assert_eq!(client.threshold(), 2);
}

#[test]
fn every_observer_confirming_satisfies_the_full_threshold() {
    let env = Env::default();
    env.mock_all_auths();
    let client = common::deploy(&env);
    let admin = Address::generate(&env);
    let first = Address::generate(&env);
    let second = Address::generate(&env);
    let third = Address::generate(&env);
    let action = action(&env, 2, ActionKind::Refund, 500);

    client.initialize(
        &admin,
        &vec![&env, first.clone(), second.clone(), third.clone()],
        &3,
    );
    client.confirm(&first, &action);
    client.confirm(&second, &action);
    client.confirm(&third, &action);

    assert!(client.is_confirmed(&action));
    assert_eq!(client.confirmation_count(&action), 3);
    assert_eq!(client.confirmations_needed(&action), 0);
}

#[test]
fn a_single_observer_can_be_the_whole_quorum() {
    let env = Env::default();
    env.mock_all_auths();
    let client = common::deploy(&env);
    let admin = Address::generate(&env);
    let only = Address::generate(&env);
    let action = action(&env, 3, ActionKind::Release, 250);

    client.initialize(&admin, &vec![&env, only.clone()], &1);
    client.confirm(&only, &action);

    assert!(client.is_confirmed(&action));
    assert_eq!(client.confirmation_count(&action), 1);
}

#[test]
fn a_confirmed_action_reports_the_confirming_observers() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, second, _third) = setup_two_of_three(&env);
    let action = action(&env, 4, ActionKind::Release, 100);

    client.confirm(&first, &action);

    assert!(client.has_confirmed(&first, &action));
    assert!(!client.has_confirmed(&second, &action));
    assert!(!client.is_confirmed(&action));
}

#[test]
fn revoking_removes_the_confirmation_from_the_count() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, second, _third) = setup_two_of_three(&env);
    let action = action(&env, 5, ActionKind::Refund, 10);

    client.confirm(&first, &action);
    client.confirm(&second, &action);
    assert!(client.is_confirmed(&action));

    client.revoke(&first, &action);
    assert!(!client.has_confirmed(&first, &action));
    assert_eq!(client.confirmation_count(&action), 1);
    assert!(!client.is_confirmed(&action));
    assert_eq!(client.confirmations_needed(&action), 1);

    client.revoke(&second, &action);
    assert_eq!(client.confirmation_count(&action), 0);
}
