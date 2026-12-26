//! Happy-path integration tests: claiming references for the first time.

use payment_reference_uniqueness::{PaymentReferenceUniqueness, PaymentReferenceUniquenessClient};
use soroban_sdk::{Env, Symbol};

fn setup() -> (Env, PaymentReferenceUniquenessClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(PaymentReferenceUniqueness, ());
    let client = PaymentReferenceUniquenessClient::new(&env, &contract_id);
    (env, client)
}

#[test]
fn a_fresh_reference_is_claimed() {
    let (env, client) = setup();
    let claimant = <soroban_sdk::Address as soroban_sdk::testutils::Address>::generate(&env);
    let invoice = Symbol::new(&env, "INV_1");

    assert!(client.claim_reference(&claimant, &invoice));
    assert!(client.is_claimed(&claimant, &invoice));
    assert_eq!(client.claimed_count(), 1);
}

#[test]
fn several_references_are_claimed_independently() {
    let (env, client) = setup();
    let claimant = <soroban_sdk::Address as soroban_sdk::testutils::Address>::generate(&env);
    let first = Symbol::new(&env, "INV_1");
    let second = Symbol::new(&env, "INV_2");
    let third = Symbol::new(&env, "PAY_2026_0003");

    assert!(client.claim_reference(&claimant, &first));
    assert!(client.claim_reference(&claimant, &second));
    assert!(client.claim_reference(&claimant, &third));

    assert_eq!(client.claimed_count(), 3);
    assert!(client.is_claimed(&claimant, &first));
    assert!(client.is_claimed(&claimant, &second));
    assert!(client.is_claimed(&claimant, &third));
}

#[test]
fn the_checked_variant_accepts_a_fresh_reference() {
    let (env, client) = setup();
    let claimant = <soroban_sdk::Address as soroban_sdk::testutils::Address>::generate(&env);
    let invoice = Symbol::new(&env, "INV_1");

    let claimed = client
        .try_claim_reference_checked(&claimant, &invoice)
        .expect("invocation should succeed");
    assert_eq!(claimed, Ok(()));
    assert!(client.is_claimed(&claimant, &invoice));
}
