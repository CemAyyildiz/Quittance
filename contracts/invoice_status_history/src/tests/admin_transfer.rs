use crate::{Error, InvoiceStatusHistory, InvoiceStatusHistoryClient, Status};
use admin_control::AdminError;
use soroban_sdk::{testutils::Address as _, Address, Env};

use super::invoice_key;

fn setup() -> (Env, Address, InvoiceStatusHistoryClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(InvoiceStatusHistory, (admin.clone(),));
    let client = InvoiceStatusHistoryClient::new(&env, &contract_id);
    (env, admin, client)
}

#[test]
fn transfer_changes_who_can_append() {
    let (env, admin, client) = setup();
    let successor = Address::generate(&env);
    let invoice = invoice_key(&env, "INV1");

    client.propose_admin(&successor);
    client.accept_admin();
    assert_eq!(client.admin(), successor);
    assert_eq!(client.pending_admin(), None);

    // Auth is enforced against the new admin by require_auth.
    env.mock_auths(&[]);
    assert!(client
        .try_append(&invoice, &Status::Pending, &Status::Paid)
        .is_err());

    env.mock_all_auths();
    client.append(&invoice, &Status::Pending, &Status::Paid);
    assert_eq!(client.history_of(&invoice).len(), 1);
    assert_ne!(client.admin(), admin);
}

#[test]
fn renounce_rejects_append_with_dedicated_error() {
    let (_env, _admin, client) = setup();
    let invoice = invoice_key(&_env, "INV1");

    let outer = client
        .try_renounce_admin(&false)
        .expect_err("confirmation is required");
    assert_eq!(outer, Ok(AdminError::ConfirmationRequired));

    client.renounce_admin(&true);
    let outer = client
        .try_append(&invoice, &Status::Pending, &Status::Paid)
        .expect_err("renounced admin cannot append");
    assert_eq!(outer, Ok(Error::AdminRenounced));
}

#[test]
fn renounce_while_proposal_pending_clears_pending() {
    let (env, _admin, client) = setup();
    let successor = Address::generate(&env);
    client.propose_admin(&successor);
    client.renounce_admin(&true);
    assert_eq!(client.pending_admin(), None);
    assert_eq!(
        client.try_accept_admin().expect_err("no pending admin"),
        Ok(AdminError::NoPendingAdmin)
    );
}

#[test]
fn contract_address_admin_can_append() {
    let env = Env::default();
    env.mock_all_auths();
    let admin_contract = env.register(InvoiceStatusHistory, (Address::generate(&env),));
    let contract_id = env.register(InvoiceStatusHistory, (admin_contract.clone(),));
    let client = InvoiceStatusHistoryClient::new(&env, &contract_id);
    let invoice = invoice_key(&env, "INV1");
    client.append(&invoice, &Status::Pending, &Status::Paid);
    assert_eq!(client.history_of(&invoice).len(), 1);
}
