//! Admin transfer, renunciation, and contract-address admin edge cases.

use fee_tier_lookup::{FeeTierLookup, FeeTierLookupClient, TierError};
use soroban_sdk::{testutils::Address as _, Address, Env};

fn setup() -> (Env, Address, Address, FeeTierLookupClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(FeeTierLookup, (&admin,));
    let client = FeeTierLookupClient::new(&env, &contract_id);
    (env, admin, contract_id, client)
}

#[test]
fn transfer_changes_who_controls_tiers() {
    let (env, admin, _id, client) = setup();
    let successor = Address::generate(&env);

    client.propose_admin(&successor);
    assert_eq!(client.pending_admin(), Some(successor.clone()));
    client.accept_admin();
    assert_eq!(client.admin(), successor);
    assert_eq!(client.pending_admin(), None);
    assert_eq!(
        client.try_accept_admin().expect_err("no pending proposal"),
        Ok(admin_control::AdminError::NoPendingAdmin)
    );

    env.mock_auths(&[]);
    assert!(client.try_set_tier(&100, &10).is_err());
    env.mock_all_auths();
    client.set_tier(&100, &10);
    assert_eq!(client.tiers().len(), 1);
    assert_ne!(client.admin(), admin);
}

#[test]
fn renounce_rejects_tier_updates_with_dedicated_error() {
    let (_env, _admin, _id, client) = setup();
    client.propose_admin(&Address::generate(&_env));
    client.renounce_admin(&true);
    assert_eq!(client.pending_admin(), None);
    assert!(client.try_accept_admin().is_err());

    let outer = client
        .try_set_tier(&100, &10)
        .expect_err("renounced admin cannot configure");
    assert_eq!(outer, Ok(TierError::AdminRenounced));
}

#[test]
fn contract_address_can_be_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let admin_contract = env.register(FeeTierLookup, (&Address::generate(&env),));
    let contract_id = env.register(FeeTierLookup, (&admin_contract,));
    let client = FeeTierLookupClient::new(&env, &contract_id);
    assert_eq!(client.admin(), admin_contract);

    client.set_tier(&100, &10);
    assert_eq!(client.fee_bps_for(&50), 10);
}
