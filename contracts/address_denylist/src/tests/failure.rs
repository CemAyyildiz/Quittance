use super::address;

use soroban_sdk::Env;

#[test]
fn a_different_admin_is_rejected() {
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    use soroban_sdk::IntoVal;
    let env = Env::default();
    let admin = address(&env);
    let other = address(&env);
    let who = address(&env);
    let contract_id = env.register(crate::AddressDenylist, (admin.clone(),));
    let api = crate::AddressDenylistClient::new(&env, &contract_id);
    env.mock_auths(&[MockAuth {
        address: &other,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "deny",
            args: (who.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(api.try_deny(&who).is_err());
    assert!(!api.is_denied(&who));
}

#[test]
#[should_panic]
fn admin_cannot_deny_self() {
    let env = Env::default();
    let admin = address(&env);
    let contract_id = env.register(crate::AddressDenylist, (admin.clone(),));
    let api = crate::AddressDenylistClient::new(&env, &contract_id);
    env.mock_all_auths();
    api.deny(&admin);
}

#[test]
#[should_panic]
fn deny_without_auth_panics() {
    let env = Env::default();
    let admin = address(&env);
    let who = address(&env);
    let contract_id = env.register(crate::AddressDenylist, (admin.clone(),));
    let api = crate::AddressDenylistClient::new(&env, &contract_id);
    api.deny(&who);
}
