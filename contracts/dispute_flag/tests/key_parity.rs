mod common;

use common::{invoice_key, register, set_contribution, setup};
use dispute_flag::{DisputeFlag, DisputeFlagClient};
use invoice_key::{invoice_key_from_env, InvoiceKey, TESTNET_PASSPHRASE};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    Address, BytesN, Env,
};

#[test]
fn on_chain_and_off_chain_key_constructors_agree_with_sdk_27() {
    let env = Env::default();
    env.ledger().set_timestamp(1_000);
    let id = "550e8400-e29b-41d4-a716-446655440000";
    let on_chain = invoice_key_from_env!(&env, TESTNET_PASSPHRASE, id);
    let off_chain = InvoiceKey::derive(TESTNET_PASSPHRASE, id);
    assert_eq!(on_chain, off_chain);

    let resolver = Address::generate(&env);
    let contract_id = env.register(DisputeFlag, (resolver,));
    let escrow = env.register(common::MockEscrow, ());
    let key = BytesN::from_array(&env, on_chain.as_bytes());
    env.mock_all_auths();
    let client = DisputeFlagClient::new(&env, &contract_id);
    client.set_escrow(&escrow);
    client.register_invoice(&escrow, &key, &900, &200);
    env.ledger().set_timestamp(1_101);
    assert!(client.is_finalizable(&key));
}

#[test]
fn upper_and_lower_case_ids_are_distinct_in_contract_storage() {
    let h = setup();
    let lower = invoice_key(&h.env, "550e8400-e29b-41d4-a716-446655440000");
    let upper = invoice_key(&h.env, "550E8400-E29B-41D4-A716-446655440000");
    assert_ne!(lower, upper);

    set_contribution(&h.env, &h.escrow, &lower, &h.payer, 100);
    register(&h, &lower, 900, 200);
    let client = h.client();
    h.env.ledger().set_timestamp(1_101);
    assert!(client.is_finalizable(&lower));
    assert!(!client.is_finalizable(&upper));
}
