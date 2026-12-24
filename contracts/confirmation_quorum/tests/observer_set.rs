mod common;

use common::{action, deploy, setup_two_of_three};
use confirmation_quorum::{ActionKind, Error, MAX_OBSERVERS};
use soroban_sdk::{testutils::Address as _, vec, Address, Env};

#[test]
fn the_configured_observer_set_is_readable() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let first = Address::generate(&env);
    let second = Address::generate(&env);

    client.initialize(&admin, &vec![&env, first.clone(), second.clone()], &1);

    assert_eq!(client.observer_count(), 2);
    assert_eq!(
        client.observers(),
        vec![&env, first.clone(), second.clone()]
    );
    assert!(client.is_observer(&first));
    assert!(client.is_observer(&second));
    assert_eq!(client.admin(), Some(admin));
    assert_eq!(client.threshold(), 1);
}

#[test]
fn an_address_outside_the_observer_set_is_not_an_observer() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let observer = Address::generate(&env);
    let outsider = Address::generate(&env);

    client.initialize(&admin, &vec![&env, observer.clone()], &1);

    assert!(client.is_observer(&observer));
    assert!(!client.is_observer(&outsider));
}

#[test]
fn the_largest_supported_observer_set_is_accepted() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let observers: std::vec::Vec<Address> = (0..MAX_OBSERVERS)
        .map(|_| Address::generate(&env))
        .collect();
    let observers = soroban_sdk::Vec::from_slice(&env, &observers);

    client.initialize(&admin, &observers, &1);

    assert_eq!(client.observer_count(), MAX_OBSERVERS);
}

#[test]
fn the_admin_can_add_and_remove_observers() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, first, _second, _third) = setup_two_of_three(&env);
    let replacement = Address::generate(&env);

    client.add_observer(&admin, &replacement);
    assert!(client.is_observer(&replacement));
    assert_eq!(client.observer_count(), 4);

    client.remove_observer(&admin, &first);
    assert!(!client.is_observer(&first));
    assert_eq!(client.observer_count(), 3);
    assert_eq!(client.observers(), vec![&env, _second, _third, replacement]);
}

#[test]
fn an_observer_cannot_be_added_twice() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, first, _second, _third) = setup_two_of_three(&env);

    let err = client
        .try_add_observer(&admin, &first)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::DuplicateObserver);
}

#[test]
fn the_observer_set_cannot_be_replaced_by_reinitializing() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, first, second, third) = setup_two_of_three(&env);
    let replacement = Address::generate(&env);

    let err = client
        .try_initialize(&admin, &vec![&env, replacement.clone()], &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::AlreadyInitialized);

    assert_eq!(
        client.observers(),
        vec![&env, first.clone(), second.clone(), third.clone()]
    );
}

#[test]
fn removing_an_observer_below_the_threshold_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let first = Address::generate(&env);
    let second = Address::generate(&env);

    client.initialize(&admin, &vec![&env, first.clone(), second.clone()], &2);

    let err = client
        .try_remove_observer(&admin, &first)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::ThresholdExceedsObservers);
    assert!(client.is_observer(&first));
}

#[test]
fn removing_an_observer_invalidates_their_confirmations() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, first, second, third) = setup_two_of_three(&env);
    let action = action(&env, 1, ActionKind::Release, 100);

    client.confirm(&first, &action);
    client.confirm(&second, &action);
    assert!(client.is_confirmed(&action));
    assert_eq!(client.confirmation_count(&action), 2);

    client.remove_observer(&admin, &first);
    assert!(!client.has_confirmed(&first, &action));
    assert_eq!(client.confirmation_count(&action), 1);
    assert!(!client.is_confirmed(&action));

    // Adding the observer back does not resurrect the old confirmation.
    client.add_observer(&admin, &first);
    assert!(!client.has_confirmed(&first, &action));
    assert_eq!(client.confirmation_count(&action), 1);
    assert!(!client.is_confirmed(&action));

    // A fresh confirmation after being re-added is accepted and counts.
    client.confirm(&first, &action);
    assert!(client.is_confirmed(&action));
    assert_eq!(client.confirmation_count(&action), 2);
    assert!(client.is_observer(&third));
}

#[test]
fn removing_an_unknown_observer_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, _first, _second, _third) = setup_two_of_three(&env);
    let outsider = Address::generate(&env);

    let err = client
        .try_remove_observer(&admin, &outsider)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::ObserverNotFound);
}

#[test]
fn an_observer_removed_before_confirming_cannot_confirm() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, first, _second, _third) = setup_two_of_three(&env);
    let action = action(&env, 2, ActionKind::Refund, 100);

    client.remove_observer(&admin, &first);
    let err = client.try_confirm(&first, &action).unwrap_err().unwrap();
    assert_eq!(err, Error::NotObserver);
}

#[test]
fn removing_the_admin_as_observer_keeps_the_admin_role() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let observer = Address::generate(&env);

    client.initialize(&admin, &vec![&env, admin.clone(), observer.clone()], &1);
    client.remove_observer(&admin, &admin);

    assert!(!client.is_observer(&admin));
    assert_eq!(client.admin(), Some(admin.clone()));

    // The removed admin can still add a new observer.
    let replacement = Address::generate(&env);
    client.add_observer(&admin, &replacement);
    assert!(client.is_observer(&replacement));
    assert!(client.is_observer(&observer));
}
