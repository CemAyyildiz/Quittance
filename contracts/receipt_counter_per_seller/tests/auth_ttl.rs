//! Negative authorization tests using explicit auth mocking and ledger TTL
//! assertions for the per-seller persistent counter (issue #1255).

use receipt_counter_per_seller::{
    DataKey, ReceiptCounterPerSeller, ReceiptCounterPerSellerClient, TTL_LEDGERS, TTL_THRESHOLD,
};
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, MockAuth, MockAuthInvoke},
    Address, Env, IntoVal,
};

fn register(env: &Env) -> (Address, ReceiptCounterPerSellerClient<'static>) {
    let contract_id = env.register(ReceiptCounterPerSeller, ());
    let client = ReceiptCounterPerSellerClient::new(env, &contract_id);
    (contract_id, client)
}

#[test]
fn next_receipt_no_rejects_an_unauthorized_caller() {
    let env = Env::default();
    let seller = Address::generate(&env);
    let stranger = Address::generate(&env);
    let (_, client) = register(&env);

    // Only the stranger is mocked; the seller never authorized the call.
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "next_receipt_no",
            args: (seller.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);

    assert!(client.try_next_receipt_no(&seller).is_err());
    assert_eq!(client.last_receipt_no(&seller), 0);
}

#[test]
fn next_receipt_no_accepts_the_mocked_seller_authorization() {
    let env = Env::default();
    let seller = Address::generate(&env);
    let (_, client) = register(&env);

    env.mock_auths(&[MockAuth {
        address: &seller,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "next_receipt_no",
            args: (seller.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);

    assert_eq!(client.next_receipt_no(&seller), 1);
}

#[test]
fn counter_lives_in_its_own_persistent_entry_and_ttl_is_extended() {
    // Production retention: 30 days renew threshold, 90 days extension.
    assert_eq!(TTL_THRESHOLD, 30 * 17_280);
    assert_eq!(TTL_LEDGERS, 90 * 17_280);
    const {
        assert!(TTL_LEDGERS <= 6_312_000);
    }

    let env = Env::default();
    env.mock_all_auths();
    let seller = Address::generate(&env);
    let (contract_id, client) = register(&env);

    assert_eq!(client.next_receipt_no(&seller), 1);

    env.as_contract(&contract_id, || {
        let key = DataKey::Counter(seller.clone());
        let stored: u64 = env.storage().persistent().get(&key).unwrap();
        assert_eq!(stored, 1);
        let ttl = env.storage().persistent().get_ttl(&key);
        assert!(ttl >= TTL_LEDGERS);
    });
}
