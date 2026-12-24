use super::invoice_key;
use crate::{InvoiceStatusHistory, InvoiceStatusHistoryClient, Status};
use soroban_sdk::{testutils::Address as _, Address, Env};

#[test]
fn unknown_invoice_has_empty_history() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let contract_id = env.register(InvoiceStatusHistory, (admin,));
    let client = InvoiceStatusHistoryClient::new(&env, &contract_id);

    assert!(client.history_of(&invoice_key(&env, "UNKNOWN")).is_empty());
}

#[test]
fn maximum_length_id_is_a_valid_invoice_id() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let contract_id = env.register(InvoiceStatusHistory, (admin,));
    let client = InvoiceStatusHistoryClient::new(&env, &contract_id);
    env.mock_all_auths();
    // 32-character maximum Symbol text is still a valid input id; it hashes
    // into the same fixed-width key as any other id.
    let invoice = invoice_key(&env, "ABCDEFGHIJKLMNOPQRSTUVWX12345678");

    client.append(&invoice, &Status::Pending, &Status::Expired);
    assert_eq!(client.history_of(&invoice).len(), 1);
}

#[test]
fn uuid_text_case_produces_distinct_histories() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let contract_id = env.register(InvoiceStatusHistory, (admin,));
    let client = InvoiceStatusHistoryClient::new(&env, &contract_id);
    env.mock_all_auths();
    let lower = invoice_key(&env, "550e8400-e29b-41d4-a716-446655440000");
    let upper = invoice_key(&env, "550E8400-E29B-41D4-A716-446655440000");
    assert_ne!(lower, upper);

    client.append(&lower, &Status::Pending, &Status::Paid);
    assert_eq!(client.history_of(&lower).len(), 1);
    assert!(client.history_of(&upper).is_empty());
}
