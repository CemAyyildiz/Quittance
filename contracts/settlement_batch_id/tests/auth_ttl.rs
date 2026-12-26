//! Negative auth tests (explicit mocking), seller scoping, and TTL assertions.

mod common;

use common::invoice_key;
use settlement_batch_id::{
    DataKey, SettlementBatchId, SettlementBatchIdClient, TTL_LEDGERS, TTL_THRESHOLD,
};
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, MockAuth, MockAuthInvoke},
    vec, Address, Env, IntoVal,
};

fn register(env: &Env) -> SettlementBatchIdClient<'static> {
    let contract_id = env.register(SettlementBatchId, ());
    SettlementBatchIdClient::new(env, &contract_id)
}

#[test]
fn start_batch_rejects_an_unauthorized_caller() {
    let env = Env::default();
    let seller = Address::generate(&env);
    let stranger = Address::generate(&env);
    let client = register(&env);
    let invoices = vec![&env, invoice_key(&env, "INV1")];

    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "start_batch",
            args: (seller.clone(), invoices.clone(), 5u32).into_val(&env),
            sub_invokes: &[],
        },
    }]);

    assert!(client.try_start_batch(&seller, &invoices, &5).is_err());
    assert_eq!(client.total_batches(), 0);
}

#[test]
fn start_batch_accepts_explicit_seller_authorization() {
    let env = Env::default();
    let seller = Address::generate(&env);
    let client = register(&env);
    let invoices = vec![&env, invoice_key(&env, "INV1")];

    env.mock_auths(&[MockAuth {
        address: &seller,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "start_batch",
            args: (seller.clone(), invoices.clone(), 5u32).into_val(&env),
            sub_invokes: &[],
        },
    }]);

    let batch_id = client.start_batch(&seller, &invoices, &5);
    assert_eq!(client.batch_size(&seller, &batch_id), 1);
}

#[test]
fn identical_invoice_sets_across_sellers_are_stored_independently() {
    let env = Env::default();
    env.mock_all_auths();
    let alice = Address::generate(&env);
    let bob = Address::generate(&env);
    let client = register(&env);
    let invoices = vec![&env, invoice_key(&env, "INV1"), invoice_key(&env, "INV2")];

    let alice_batch = client.start_batch(&alice, &invoices, &5);
    let bob_batch = client.start_batch(&bob, &invoices, &5);

    assert_ne!(alice_batch, bob_batch);
    assert_eq!(client.total_batches(), 2);
    assert_eq!(client.batch_size(&alice, &alice_batch), 2);
    assert_eq!(client.batch_size(&bob, &bob_batch), 2);
    assert_eq!(client.batch_size(&alice, &bob_batch), 0);
    assert_eq!(client.batch_size(&bob, &alice_batch), 0);
}

#[test]
fn batch_is_stored_in_its_own_persistent_entry_with_extended_ttl() {
    // Production retention: 30 days renew threshold, 90 days extension.
    assert_eq!(TTL_THRESHOLD, 30 * 17_280);
    assert_eq!(TTL_LEDGERS, 90 * 17_280);
    const {
        assert!(TTL_LEDGERS <= 6_312_000);
    }

    let env = Env::default();
    env.mock_all_auths();
    let seller = Address::generate(&env);
    let contract_id = env.register(SettlementBatchId, ());
    let client = SettlementBatchIdClient::new(&env, &contract_id);
    let invoices = vec![&env, invoice_key(&env, "INV1")];

    let batch_id = client.start_batch(&seller, &invoices, &5);

    env.as_contract(&contract_id, || {
        let key = DataKey::BatchV3(seller.clone(), batch_id.clone());
        assert!(env.storage().persistent().has(&key));
        assert!(env
            .storage()
            .instance()
            .get::<_, settlement_batch_id::Batch>(&key)
            .is_none());
        let ttl = env.storage().persistent().get_ttl(&key);
        assert!(ttl >= TTL_LEDGERS);
    });
}
