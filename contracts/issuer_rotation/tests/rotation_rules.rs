mod common;

use common::invoice_key;
use issuer_rotation::{IssuerRotation, IssuerRotationClient};
use soroban_sdk::{testutils::Address as _, Address, Env};

#[test]
fn a_second_rotation_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(IssuerRotation, ());
    let client = IssuerRotationClient::new(&env, &contract_id);
    let invoice = invoice_key(&env, "one_time");
    let first = Address::generate(&env);
    let second = Address::generate(&env);
    let third = Address::generate(&env);

    client.initialize(&invoice, &first);
    client.rotate_issuer(&invoice, &first, &second);
    assert!(client.try_rotate_issuer(&invoice, &second, &third).is_err());
    assert_eq!(client.issuer(&invoice), Some(second));
}

#[test]
fn upper_and_lower_case_ids_are_distinct_invoices() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(IssuerRotation, ());
    let client = IssuerRotationClient::new(&env, &contract_id);
    let lower = invoice_key(&env, "550e8400-e29b-41d4-a716-446655440000");
    let upper = invoice_key(&env, "550E8400-E29B-41D4-A716-446655440000");
    let issuer = Address::generate(&env);

    client.initialize(&lower, &issuer);
    assert_eq!(client.issuer(&lower), Some(issuer));
    assert_eq!(client.issuer(&upper), None);
}
