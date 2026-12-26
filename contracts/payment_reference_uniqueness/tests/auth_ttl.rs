//! Negative auth tests (explicit mocking), claimant scoping, release, and TTL
//! assertions (issue #1255).

use payment_reference_uniqueness::{
    DataKey, PaymentReferenceUniqueness, PaymentReferenceUniquenessClient, TTL_LEDGERS,
    TTL_THRESHOLD,
};
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, MockAuth, MockAuthInvoke},
    Address, Env, IntoVal, Symbol,
};

fn register(env: &Env) -> (Address, PaymentReferenceUniquenessClient<'static>) {
    let contract_id = env.register(PaymentReferenceUniqueness, ());
    let client = PaymentReferenceUniquenessClient::new(env, &contract_id);
    (contract_id, client)
}

#[test]
fn claim_requires_claimant_auth() {
    let env = Env::default();
    let claimant = Address::generate(&env);
    let stranger = Address::generate(&env);
    let (_, client) = register(&env);
    let reference = Symbol::new(&env, "INV_1");

    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "claim_reference",
            args: (claimant.clone(), reference.clone()).into_val(&env),
            sub_invokes: &[],
        },
    }]);

    assert!(client.try_claim_reference(&claimant, &reference).is_err());
    assert!(!client.is_claimed(&claimant, &reference));
}

#[test]
fn release_requires_claimant_auth_and_only_the_owner_can_release() {
    let env = Env::default();
    let claimant = Address::generate(&env);
    let (_, client) = register(&env);
    let reference = Symbol::new(&env, "INV_1");

    env.mock_all_auths();
    assert!(client.claim_reference(&claimant, &reference));

    env.mock_auths(&[]);
    assert!(client.try_release(&claimant, &reference).is_err());
    assert!(client.is_claimed(&claimant, &reference));

    env.mock_all_auths();
    assert!(client.release(&claimant, &reference));
    assert!(!client.is_claimed(&claimant, &reference));
    assert!(!client.release(&claimant, &reference));
}

#[test]
fn claims_are_scoped_per_claimant() {
    let env = Env::default();
    env.mock_all_auths();
    let alice = Address::generate(&env);
    let bob = Address::generate(&env);
    let (_, client) = register(&env);
    let reference = Symbol::new(&env, "INV_1");

    assert!(client.claim_reference(&alice, &reference));
    // Bob can claim the same reference: uniqueness is per claimant.
    assert!(client.claim_reference(&bob, &reference));
    assert!(client.is_claimed(&alice, &reference));
    assert!(client.is_claimed(&bob, &reference));
    assert_eq!(client.claimed_count(), 2);
}

#[test]
fn claim_is_persistent_and_ttl_is_extended() {
    // Production retention: 30 days renew threshold, 90 days extension.
    assert_eq!(TTL_THRESHOLD, 30 * 17_280);
    assert_eq!(TTL_LEDGERS, 90 * 17_280);
    const {
        assert!(TTL_LEDGERS <= 6_312_000);
    }

    let env = Env::default();
    env.mock_all_auths();
    let claimant = Address::generate(&env);
    let (contract_id, client) = register(&env);
    let reference = Symbol::new(&env, "INV_1");
    client.claim_reference(&claimant, &reference);

    env.as_contract(&contract_id, || {
        let key = DataKey::Claim(claimant.clone(), reference.clone());
        assert!(env.storage().persistent().has(&key));
        let ttl = env.storage().persistent().get_ttl(&key);
        assert!(ttl >= TTL_LEDGERS);
    });
}
