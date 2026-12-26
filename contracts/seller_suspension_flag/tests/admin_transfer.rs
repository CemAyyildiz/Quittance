use admin_control::AdminError;
use seller_suspension_flag::{SellerSuspensionFlag, SellerSuspensionFlagClient};
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    Address, Env, IntoVal,
};

fn setup() -> (Env, Address, Address, SellerSuspensionFlagClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(SellerSuspensionFlag, (admin.clone(),));
    let client = SellerSuspensionFlagClient::new(&env, &contract_id);
    (env, admin, contract_id, client)
}

#[test]
fn transfer_changes_who_can_suspend() {
    let (env, admin, contract_id, client) = setup();
    let successor = Address::generate(&env);
    let seller = Address::generate(&env);

    client.propose_admin(&successor);
    assert_eq!(client.pending_admin(), Some(successor.clone()));
    client.accept_admin();
    assert_eq!(client.admin(), successor);
    assert_eq!(
        client.try_accept_admin().expect_err("no pending proposal"),
        Ok(AdminError::NoPendingAdmin)
    );

    // Explicitly authorizing the old admin is not enough any more.
    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "suspend",
            args: (seller.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(client.try_suspend(&seller).is_err());
    assert!(!client.is_suspended(&seller));

    env.mock_all_auths();
    client.suspend(&seller);
    assert!(client.is_suspended(&seller));
}

#[test]
fn renounce_clears_pending_proposal_and_blocks_writes() {
    let (env, _admin, _contract_id, client) = setup();
    let successor = Address::generate(&env);
    let seller = Address::generate(&env);
    client.propose_admin(&successor);

    client.renounce_admin(&true);
    assert_eq!(client.pending_admin(), None);
    assert!(client.try_accept_admin().is_err());
    assert!(client.try_suspend(&seller).is_err());
    assert_eq!(
        client.try_admin().expect_err("admin cleared"),
        Ok(AdminError::AdminRenounced)
    );
}

#[test]
fn contract_address_can_be_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let admin_contract = env.register(SellerSuspensionFlag, (Address::generate(&env),));
    let contract_id = env.register(SellerSuspensionFlag, (admin_contract.clone(),));
    let client = SellerSuspensionFlagClient::new(&env, &contract_id);
    let seller = Address::generate(&env);
    assert_eq!(client.admin(), admin_contract);
    client.suspend(&seller);
    assert!(client.is_suspended(&seller));
}
