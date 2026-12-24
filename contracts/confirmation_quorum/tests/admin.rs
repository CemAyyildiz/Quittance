mod common;

use common::{action, setup_two_of_three};
use confirmation_quorum::{ActionKind, Error};
use soroban_sdk::{testutils::Address as _, Address, Env};

#[test]
fn administrator_transfer_is_two_step() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, first, _second, _third) = setup_two_of_three(&env);
    let new_admin = Address::generate(&env);

    client.propose_admin(&admin, &new_admin);
    assert_eq!(client.admin(), Some(admin.clone()));
    assert_eq!(client.pending_admin(), Some(new_admin.clone()));

    // The proposed admin must accept before becoming admin.
    client.accept_admin(&new_admin);
    assert_eq!(client.admin(), Some(new_admin.clone()));
    assert_eq!(client.pending_admin(), None);

    let action = action(&env, 1, ActionKind::Release, 10);
    // The old admin can no longer configure the quorum.
    let err = client.try_set_threshold(&admin, &1).unwrap_err().unwrap();
    assert_eq!(err, Error::Unauthorized);

    // The new admin can configure it.
    client.set_threshold(&new_admin, &1);
    assert_eq!(client.threshold(), 1);
    assert!(client.is_observer(&first));
    assert!(!client.is_confirmed(&action));
}

#[test]
fn a_non_pending_address_cannot_accept_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, _first, _second, _third) = setup_two_of_three(&env);
    let outsider = Address::generate(&env);

    assert_eq!(
        client.try_accept_admin(&outsider).unwrap_err().unwrap(),
        Error::NoPendingAdmin
    );

    client.propose_admin(&admin, &Address::generate(&env));
    assert_eq!(
        client.try_accept_admin(&outsider).unwrap_err().unwrap(),
        Error::Unauthorized
    );
    assert_eq!(client.admin(), Some(admin));
}

#[test]
fn proposing_admin_requires_the_current_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, _first, _second, _third) = setup_two_of_three(&env);
    let outsider = Address::generate(&env);
    let candidate = Address::generate(&env);

    let err = client
        .try_propose_admin(&outsider, &candidate)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::Unauthorized);
    assert_eq!(client.pending_admin(), None);
}

#[test]
fn accepting_admin_requires_the_new_admin_authorization() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, _first, _second, _third) = setup_two_of_three(&env);
    let new_admin = Address::generate(&env);

    client.propose_admin(&admin, &new_admin);
    env.set_auths(&[]);

    assert!(client.try_accept_admin(&new_admin).is_err());
    assert_eq!(client.admin(), Some(admin));
    assert_eq!(client.pending_admin(), Some(new_admin));
}
