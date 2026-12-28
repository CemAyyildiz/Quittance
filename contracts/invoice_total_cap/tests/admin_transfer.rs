use admin_control::AdminError;
use invoice_total_cap::{CapError, InvoiceTotalCap, InvoiceTotalCapClient};
use soroban_sdk::{testutils::Address as _, Address, Env};

fn setup() -> (Env, Address, InvoiceTotalCapClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(InvoiceTotalCap, ());
    let client = InvoiceTotalCapClient::new(&env, &contract_id);
    client
        .try_initialize(&admin, &1_000)
        .expect("initialize should succeed")
        .expect("contract should accept initialization");
    (env, admin, client)
}

#[test]
fn transfer_changes_who_can_change_the_cap() {
    let (env, admin, client) = setup();
    let successor = Address::generate(&env);

    client.propose_admin(&successor);
    client.accept_admin();
    assert_eq!(client.admin(), successor);
    assert_eq!(client.pending_admin(), None);
    assert_eq!(
        client.try_accept_admin().expect_err("no pending proposal"),
        Ok(AdminError::NoPendingAdmin)
    );

    env.mock_auths(&[]);
    assert!(client.try_set_cap(&2_000).is_err());
    env.mock_all_auths();
    client.set_cap(&2_000);
    assert_eq!(client.cap(), 2_000);
    assert_ne!(client.admin(), admin);
}

#[test]
fn renounce_while_proposal_pending_clears_state_and_rejects_set_cap() {
    let (env, _admin, client) = setup();
    client.propose_admin(&Address::generate(&env));
    client.renounce_admin(&true);
    assert_eq!(client.pending_admin(), None);
    assert!(client.try_accept_admin().is_err());

    let outer = client
        .try_set_cap(&2_000)
        .expect_err("renounced admin cannot update cap");
    assert_eq!(outer, Ok(CapError::AdminRenounced));
    assert_eq!(
        client.try_admin().expect_err("admin cleared"),
        Ok(AdminError::AdminRenounced)
    );
}

#[test]
fn contract_address_can_be_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let admin_contract = env.register(InvoiceTotalCap, ());
    let admin_client = InvoiceTotalCapClient::new(&env, &admin_contract);
    admin_client
        .try_initialize(&Address::generate(&env), &10)
        .expect("inner admin init")
        .expect("inner init ok");
    let contract_id = env.register(InvoiceTotalCap, ());
    let client = InvoiceTotalCapClient::new(&env, &contract_id);
    client
        .try_initialize(&admin_contract, &1_000)
        .expect("initialize should succeed")
        .expect("contract should accept initialization");
    assert_eq!(client.admin(), admin_contract);
    client.set_cap(&2_000);
    assert_eq!(client.cap(), 2_000);
}
