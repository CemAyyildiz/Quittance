mod common;

use common::{action, setup_two_of_three};
use confirmation_quorum::{ActionKind, ConfirmationQuorum, ConfirmationQuorumClient};
use soroban_sdk::testutils::Address as _;
use soroban_sdk::testutils::Events;
use soroban_sdk::{vec, Address, Env};

#[test]
fn configuration_changes_publish_events() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(ConfirmationQuorum, ());
    let client = ConfirmationQuorumClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let first = Address::generate(&env);
    let second = Address::generate(&env);

    client.initialize(&admin, &vec![&env, first.clone(), second.clone()], &2);
    assert!(!env.events().all().events().is_empty());

    let added = Address::generate(&env);
    client.add_observer(&admin, &added);
    assert!(!env.events().all().events().is_empty());

    client.remove_observer(&admin, &added);
    assert!(!env.events().all().events().is_empty());

    client.set_threshold(&admin, &1);
    assert!(!env.events().all().events().is_empty());

    client.set_validity_period(&admin, &100);
    assert!(!env.events().all().events().is_empty());
}

#[test]
fn confirm_and_revoke_publish_events() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, first, _second, _third) = setup_two_of_three(&env);
    let action = action(&env, 1, ActionKind::Release, 50);

    client.confirm(&first, &action);
    assert_eq!(env.events().all().events().len(), 1);

    client.revoke(&first, &action);
    assert_eq!(env.events().all().events().len(), 1);
}

#[test]
fn admin_transfer_publishes_events() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, _first, _second, _third) = setup_two_of_three(&env);
    let new_admin = Address::generate(&env);

    client.propose_admin(&admin, &new_admin);
    assert_eq!(env.events().all().events().len(), 1);

    client.accept_admin(&new_admin);
    assert_eq!(env.events().all().events().len(), 1);
}
