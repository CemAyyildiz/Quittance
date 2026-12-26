use super::address;
use soroban_sdk::Env;

fn setup(env: &Env) -> (soroban_sdk::Address, crate::AddressDenylistClient<'static>) {
    let admin = address(env);
    let contract_id = env.register(crate::AddressDenylist, (admin.clone(),));
    (admin, crate::AddressDenylistClient::new(env, &contract_id))
}

#[test]
fn admin_transfer_and_renounce_edge_cases() {
    let env = Env::default();
    env.mock_all_auths();
    let (admin, api) = setup(&env);
    let successor = address(&env);
    let who = address(&env);

    api.propose_admin(&successor);
    assert_eq!(api.pending_admin(), Some(successor.clone()));
    api.accept_admin();
    assert_eq!(api.admin(), successor);
    assert_ne!(api.admin(), admin);

    // Renounce with a pending proposal clears the proposal and blocks writes.
    let third = address(&env);
    api.propose_admin(&third);
    api.renounce_admin(&true);
    assert_eq!(api.pending_admin(), None);
    assert!(api.try_accept_admin().is_err());
    assert_eq!(
        api.try_admin().expect_err("admin is cleared"),
        Ok(admin_control::AdminError::AdminRenounced)
    );
    assert!(api.try_deny(&who).is_err());
}

#[test]
fn contract_address_can_be_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let admin_contract = env.register(crate::AddressDenylist, (address(&env),));
    let contract_id = env.register(crate::AddressDenylist, (admin_contract.clone(),));
    let api = crate::AddressDenylistClient::new(&env, &contract_id);
    let who = address(&env);

    assert_eq!(api.admin(), admin_contract);
    api.deny(&who);
    assert!(api.is_denied(&who));
}
