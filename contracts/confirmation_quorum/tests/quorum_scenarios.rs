mod common;

use common::{action, deploy, setup_two_of_three};
use confirmation_quorum::{ActionKind, Error};
use soroban_sdk::{testutils::Address as _, vec, Address, Env};

#[test]
fn every_action_descriptor_keeps_its_own_quorum() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, second, _third) = setup_two_of_three(&env);
    let action_a = action(&env, 1, ActionKind::Release, 100);
    let action_b = action(&env, 2, ActionKind::Release, 100);

    client.confirm(&first, &action_a);
    client.confirm(&second, &action_a);
    client.confirm(&first, &action_b);

    assert!(client.is_confirmed(&action_a));
    assert!(!client.is_confirmed(&action_b));
    assert_eq!(client.confirmation_count(&action_a), 2);
    assert_eq!(client.confirmation_count(&action_b), 1);
}

#[test]
fn any_subset_of_observers_can_form_the_quorum() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let first = Address::generate(&env);
    let second = Address::generate(&env);
    let third = Address::generate(&env);

    client.initialize(
        &admin,
        &vec![&env, first.clone(), second.clone(), third.clone()],
        &2,
    );

    let subset_one = action(&env, 10, ActionKind::Release, 1);
    let subset_two = action(&env, 11, ActionKind::Refund, 2);
    let subset_three = action(&env, 12, ActionKind::Release, 3);

    client.confirm(&first, &subset_one);
    client.confirm(&second, &subset_one);

    client.confirm(&second, &subset_two);
    client.confirm(&third, &subset_two);

    client.confirm(&first, &subset_three);
    client.confirm(&third, &subset_three);

    for descriptor in [subset_one, subset_two, subset_three] {
        assert!(client.is_confirmed(&descriptor));
    }
}

#[test]
fn a_repeated_confirmation_cannot_inflate_the_count() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, _second, _third) = setup_two_of_three(&env);
    let action = action(&env, 13, ActionKind::Release, 100);

    client.confirm(&first, &action);
    assert!(client.try_confirm(&first, &action).is_err());
    assert_eq!(client.confirmation_count(&action), 1);
    assert!(!client.is_confirmed(&action));
}

#[test]
fn a_quorum_is_reached_even_when_some_observers_stay_silent() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, second, silent) = setup_two_of_three(&env);
    let action = action(&env, 14, ActionKind::Release, 100);

    client.confirm(&first, &action);
    client.confirm(&second, &action);

    assert!(client.is_confirmed(&action));
    assert_eq!(client.confirmation_count(&action), 2);
    assert!(!client.has_confirmed(&silent, &action));
}

#[test]
fn confirming_requires_the_authorization_of_the_observer_itself() {
    let env = Env::default();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let observer = Address::generate(&env);
    let action = action(&env, 15, ActionKind::Release, 100);

    env.mock_all_auths();
    client.initialize(&admin, &vec![&env, observer.clone()], &1);
    env.set_auths(&[]);

    assert!(client.try_confirm(&observer, &action).is_err());
    assert_eq!(client.confirmation_count(&action), 0);
}

#[test]
fn the_quorum_records_the_authorizing_observer() {
    let env = Env::default();
    env.mock_all_auths();
    let client = deploy(&env);
    let admin = Address::generate(&env);
    let observer = Address::generate(&env);
    let action = action(&env, 16, ActionKind::Release, 100);

    client.initialize(&admin, &vec![&env, observer.clone()], &1);
    client.confirm(&observer, &action);

    let auths = env.auths();
    assert!(!auths.is_empty());
    let confirmed_by_observer = auths.iter().any(|(address, _)| address == &observer);
    assert!(confirmed_by_observer);
}

#[test]
fn a_rejected_confirmation_leaves_the_quorum_untouched() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, _second, _third) = setup_two_of_three(&env);
    let outsider = Address::generate(&env);
    let action = action(&env, 17, ActionKind::Release, 100);

    client.confirm(&first, &action);
    let err = client.try_confirm(&outsider, &action).unwrap_err().unwrap();
    assert_eq!(err, Error::NotObserver);
    assert_eq!(client.confirmation_count(&action), 1);
    assert!(!client.is_confirmed(&action));
}

#[test]
fn an_observer_can_only_revoke_its_own_confirmation() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, second, _third) = setup_two_of_three(&env);
    let action = action(&env, 18, ActionKind::Release, 100);

    client.confirm(&first, &action);
    let err = client.try_revoke(&second, &action).unwrap_err().unwrap();
    assert_eq!(err, Error::NotConfirmed);
    assert!(client.has_confirmed(&first, &action));

    client.revoke(&first, &action);
    assert!(!client.has_confirmed(&first, &action));

    // After revoking, the observer can confirm again.
    client.confirm(&first, &action);
    assert!(client.has_confirmed(&first, &action));
}
