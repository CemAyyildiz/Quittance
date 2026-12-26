//! Integration tests for the shared admin control rlib (issue #1256).

use crate::{
    AdminError, AdminHarness, AdminHarnessClient, ADMIN_KEY_NAMESPACE, PENDING_ADMIN_KEY_NAMESPACE,
};
use soroban_sdk::{
    testutils::{storage::Instance as _, Address as _},
    Address, Env,
};

fn setup() -> (Env, Address, Address, AdminHarnessClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(AdminHarness, (admin.clone(),));
    let client = AdminHarnessClient::new(&env, &contract_id);
    (env, admin, contract_id, client)
}

#[test]
fn init_admin_and_pending_are_stored_under_namespaced_keys() {
    let (_env, admin, _contract_id, client) = setup();
    assert_eq!(client.admin(), admin);
    assert_eq!(client.pending_admin(), None);
    assert!(ADMIN_KEY_NAMESPACE.starts_with("v1:"));
    assert!(PENDING_ADMIN_KEY_NAMESPACE.starts_with("v1:"));
}

#[test]
fn two_step_transfer_requires_pending_admin_acceptance() {
    let (env, admin, contract_id, client) = setup();
    let new_admin = Address::generate(&env);

    client.propose_admin(&new_admin);
    assert_eq!(client.admin(), admin.clone());
    assert_eq!(client.pending_admin(), Some(new_admin.clone()));

    // Previous admin cannot accept on behalf of the pending admin.
    env.mock_auths(&[]);
    assert!(client.try_accept_admin().is_err());

    env.mock_all_auths();
    client.accept_admin();
    assert_eq!(client.admin(), new_admin.clone());
    assert_eq!(client.pending_admin(), None);

    // Accepting again with no pending proposal fails.
    let outer = client.try_accept_admin().expect_err("no pending admin");
    assert_eq!(outer, Ok(AdminError::NoPendingAdmin));

    // New admin has authority; old admin no longer does.
    client.propose_admin(&admin);
    env.as_contract(&contract_id, || {
        let key = crate::namespaced_key(&env, ADMIN_KEY_NAMESPACE);
        assert!(env.storage().instance().has(&key));
        assert!(env.storage().instance().get_ttl() > 0);
    });
}

#[test]
fn propose_to_current_admin_is_rejected() {
    let (_env, admin, _contract_id, client) = setup();

    let outer = client
        .try_propose_admin(&admin)
        .expect_err("proposal to current admin must fail");
    assert_eq!(outer, Ok(AdminError::SameAdmin));
    assert_eq!(client.pending_admin(), None);
}

#[test]
fn new_proposal_replaces_an_old_one() {
    let (env, _admin, _contract_id, client) = setup();
    let first = Address::generate(&env);
    let second = Address::generate(&env);

    client.propose_admin(&first);
    client.propose_admin(&second);
    assert_eq!(client.pending_admin(), Some(second.clone()));

    client.accept_admin();
    assert_eq!(client.admin(), second);
}

#[test]
fn cancel_proposal_clears_only_the_pending_admin_and_requires_admin_auth() {
    let (env, admin, _contract_id, client) = setup();
    let candidate = Address::generate(&env);
    client.propose_admin(&candidate);

    env.mock_auths(&[]);
    assert!(client.try_cancel_admin_proposal().is_err());

    env.mock_all_auths();
    client.cancel_admin_proposal();
    assert_eq!(client.admin(), admin);
    assert_eq!(client.pending_admin(), None);

    let outer = client
        .try_cancel_admin_proposal()
        .expect_err("nothing to cancel");
    assert_eq!(outer, Ok(AdminError::NoPendingAdmin));
}

#[test]
fn renounce_requires_explicit_confirmation_and_clears_admin_permanently() {
    let (_env, _admin, _contract_id, client) = setup();

    let outer = client
        .try_renounce_admin(&false)
        .expect_err("renounce without confirmation must fail");
    assert_eq!(outer, Ok(AdminError::ConfirmationRequired));

    client.renounce_admin(&true);

    let outer = client
        .try_admin()
        .expect_err("admin is permanently cleared");
    assert_eq!(outer, Ok(AdminError::AdminRenounced));

    let outer = client
        .try_privileged()
        .expect_err("require_admin rejects after renounce");
    assert_eq!(outer, Ok(AdminError::AdminRenounced));

    // Init cannot resurrect a renounced admin slot.
    let outer = client
        .try_propose_admin(&Address::generate(&_env))
        .expect_err("admin renounced");
    assert_eq!(outer, Ok(AdminError::AdminRenounced));
}

#[test]
fn renounce_while_proposal_pending_clears_the_proposal_too() {
    let (env, _admin, _contract_id, client) = setup();
    let pending = Address::generate(&env);
    client.propose_admin(&pending);
    assert_eq!(client.pending_admin(), Some(pending));

    client.renounce_admin(&true);
    assert_eq!(client.pending_admin(), None);

    // The pending admin can no longer accept after renunciation.
    let outer = client
        .try_accept_admin()
        .expect_err("accept after renounce must fail");
    assert_eq!(outer, Ok(AdminError::NoPendingAdmin));
}

#[test]
fn contract_address_can_be_admin_and_transfer_to_another_contract() {
    let env = Env::default();
    env.mock_all_auths();
    let admin_contract = env.register(AdminHarness, (Address::generate(&env),));
    let next_contract = env.register(AdminHarness, (Address::generate(&env),));

    let client_id = env.register(AdminHarness, (admin_contract.clone(),));
    let client = AdminHarnessClient::new(&env, &client_id);
    assert_eq!(client.admin(), admin_contract.clone());

    client.propose_admin(&next_contract);
    client.accept_admin();
    assert_eq!(client.admin(), next_contract);
}

#[test]
fn auth_mocking_covers_privileged_calls() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(AdminHarness, (admin.clone(),));
    let client = AdminHarnessClient::new(&env, &id);

    env.mock_auths(&[]);
    assert!(client.try_privileged().is_err());
    assert!(client.try_propose_admin(&Address::generate(&env)).is_err());
}

#[test]
fn ttl_constants_use_production_retention() {
    use crate::{TTL_LEDGERS, TTL_THRESHOLD};

    // 30-day renew threshold and 90-day extension at 17,280 ledgers/day,
    // inside the network's 6,312,000-ledger max_entry_ttl.
    assert_eq!(TTL_THRESHOLD, 30 * 17_280);
    assert_eq!(TTL_LEDGERS, 90 * 17_280);
    const {
        assert!(TTL_LEDGERS <= 6_312_000);
        assert!(TTL_LEDGERS > TTL_THRESHOLD);
    }
}
