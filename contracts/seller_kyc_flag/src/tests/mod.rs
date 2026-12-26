mod admin_control;
mod boundaries;
mod errors;
mod happy_path;

use crate::{SellerKycFlag, SellerKycFlagClient};
use ::admin_control::AdminError;
use soroban_sdk::{testutils::Address as _, Address, Env};

fn admin_transfer_setup() -> (Env, Address, Address, SellerKycFlagClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(SellerKycFlag, (admin.clone(),));
    let client = SellerKycFlagClient::new(&env, &contract_id);
    (env, admin, contract_id, client)
}

#[test]
fn admin_transfer_controls_privileged_writes() {
    let (env, admin, _contract_id, client) = admin_transfer_setup();
    let successor = Address::generate(&env);
    let seller = Address::generate(&env);

    client.propose_admin(&successor);
    assert_eq!(client.pending_admin(), Some(successor.clone()));
    client.accept_admin();
    assert_eq!(client.admin(), successor);
    client.set_verified(&seller, &true);
    assert!(client.is_verified(&seller));
    assert_ne!(client.admin(), admin);
}

#[test]
fn renounce_permanently_blocks_privileged_writes() {
    let (env, _admin, _contract_id, client) = admin_transfer_setup();
    let seller = Address::generate(&env);

    client.renounce_admin(&true);
    assert!(client.try_set_verified(&seller, &true).is_err());
    assert_eq!(
        client.try_admin().expect_err("admin is cleared"),
        Ok(AdminError::AdminRenounced)
    );
}

#[test]
fn renounce_while_proposal_pending_clears_proposal() {
    let (env, _admin, _contract_id, client) = admin_transfer_setup();
    let successor = Address::generate(&env);
    client.propose_admin(&successor);
    client.renounce_admin(&true);
    assert_eq!(client.pending_admin(), None);
    assert!(client.try_accept_admin().is_err());
}

#[test]
fn contract_address_can_be_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let admin_contract = env.register(SellerKycFlag, (Address::generate(&env),));
    let contract_id = env.register(SellerKycFlag, (admin_contract.clone(),));
    let client = SellerKycFlagClient::new(&env, &contract_id);
    assert_eq!(client.admin(), admin_contract);

    let seller = Address::generate(&env);
    client.set_verified(&seller, &true);
    assert!(client.is_verified(&seller));
}
