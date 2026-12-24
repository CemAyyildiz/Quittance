mod common;

use common::{action, deploy, setup_two_of_three};
use confirmation_quorum::{ActionKind, Error, MAX_OBSERVERS};
use soroban_sdk::{testutils::Address as _, vec, Address, Env};

#[test]
fn the_quorum_cannot_be_configured_twice() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let observer = Address::generate(&env);

    client.initialize(&admin, &vec![&env, observer.clone()], &1);

    let err = client
        .try_initialize(&admin, &vec![&env, observer.clone()], &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::AlreadyInitialized);
}

#[test]
fn an_empty_observer_set_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);

    let err = client
        .try_initialize(&admin, &vec![&env], &0)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::EmptyObserverSet);
}

#[test]
fn a_duplicated_observer_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let observer = Address::generate(&env);

    let err = client
        .try_initialize(&admin, &vec![&env, observer.clone(), observer.clone()], &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::DuplicateObserver);
}

#[test]
fn an_observer_set_larger_than_the_maximum_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let observers: std::vec::Vec<Address> = (0..=MAX_OBSERVERS)
        .map(|_| Address::generate(&env))
        .collect();
    let observers = soroban_sdk::Vec::from_slice(&env, &observers);

    let err = client
        .try_initialize(&admin, &observers, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::TooManyObservers);
}

#[test]
fn a_zero_threshold_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let observer = Address::generate(&env);

    let err = client
        .try_initialize(&admin, &vec![&env, observer.clone()], &0)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::InvalidThreshold);
}

#[test]
fn a_threshold_above_the_observer_count_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let observer = Address::generate(&env);

    let err = client
        .try_initialize(&admin, &vec![&env, observer.clone()], &2)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::ThresholdExceedsObservers);
}

#[test]
fn an_address_outside_the_observer_set_cannot_confirm() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, _first, _second, _third) = setup_two_of_three(&env);
    let outsider = Address::generate(&env);
    let action = action(&env, 1, ActionKind::Release, 10);

    let err = client.try_confirm(&outsider, &action).unwrap_err().unwrap();
    assert_eq!(err, Error::NotObserver);
    assert_eq!(client.confirmation_count(&action), 0);
}

#[test]
fn an_observer_cannot_confirm_the_same_action_twice() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, _second, _third) = setup_two_of_three(&env);
    let action = action(&env, 2, ActionKind::Release, 10);

    client.confirm(&first, &action);
    let err = client.try_confirm(&first, &action).unwrap_err().unwrap();
    assert_eq!(err, Error::AlreadyConfirmed);
    assert_eq!(client.confirmation_count(&action), 1);
}

#[test]
fn a_confirmation_before_initialization_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let observer = Address::generate(&env);
    let action = action(&env, 3, ActionKind::Release, 10);

    let err = client.try_confirm(&observer, &action).unwrap_err().unwrap();
    assert_eq!(err, Error::NotInitialized);
}

#[test]
fn configuring_the_quorum_requires_the_admin_authorization() {
    let env = Env::default();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let observer = Address::generate(&env);

    assert!(client
        .try_initialize(&admin, &vec![&env, observer.clone()], &1)
        .is_err());
    assert_eq!(client.observer_count(), 0);
}

#[test]
fn confirming_requires_the_observer_authorization() {
    let env = Env::default();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let observer = Address::generate(&env);
    let action = action(&env, 4, ActionKind::Release, 10);

    env.mock_all_auths();
    client.initialize(&admin, &vec![&env, observer.clone()], &1);
    env.set_auths(&[]);

    assert!(client.try_confirm(&observer, &action).is_err());
    assert_eq!(client.confirmation_count(&action), 0);
}

#[test]
fn configuration_changes_require_the_current_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, _second, _third) = setup_two_of_three(&env);
    let outsider = Address::generate(&env);

    assert_eq!(
        client
            .try_add_observer(&outsider, &Address::generate(&env))
            .unwrap_err()
            .unwrap(),
        Error::Unauthorized
    );
    assert_eq!(
        client
            .try_remove_observer(&outsider, &first)
            .unwrap_err()
            .unwrap(),
        Error::Unauthorized
    );
    assert_eq!(
        client
            .try_set_threshold(&outsider, &1)
            .unwrap_err()
            .unwrap(),
        Error::Unauthorized
    );
    assert_eq!(
        client
            .try_set_validity_period(&outsider, &100)
            .unwrap_err()
            .unwrap(),
        Error::Unauthorized
    );
}

#[test]
fn revoking_without_a_confirmation_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, _second, _third) = setup_two_of_three(&env);
    let action = action(&env, 5, ActionKind::Refund, 10);

    let err = client.try_revoke(&first, &action).unwrap_err().unwrap();
    assert_eq!(err, Error::NotConfirmed);
}

#[test]
fn a_zero_validity_period_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, _first, _second, _third) = setup_two_of_three(&env);

    let err = client
        .try_set_validity_period(&admin, &0)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::InvalidValidityPeriod);
}
