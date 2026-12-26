//! Negative auth tests with explicit mocking, committer binding, expiry
//! cleanup, and TTL assertions (issue #1255).

use memo_commit_reveal::{
    memo_hash, DataKey, Error, MemoCommitReveal, MemoCommitRevealClient, COMMITMENT_TTL_LEDGERS,
    TTL_LEDGERS, TTL_THRESHOLD,
};
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    Address, BytesN, Env, IntoVal, String,
};

fn register(env: &Env) -> (Address, MemoCommitRevealClient<'static>) {
    let contract_id = env.register(MemoCommitReveal, ());
    let client = MemoCommitRevealClient::new(env, &contract_id);
    (contract_id, client)
}

fn hash_of(env: &Env, memo: &str) -> BytesN<32> {
    BytesN::from_array(env, &memo_hash(memo.as_bytes()))
}

#[test]
fn commit_requires_committer_auth() {
    let env = Env::default();
    let committer = Address::generate(&env);
    let stranger = Address::generate(&env);
    let (_, client) = register(&env);
    let hash = hash_of(&env, "INV-42");

    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "commit",
            args: (committer.clone(), hash.clone()).into_val(&env),
            sub_invokes: &[],
        },
    }]);

    assert!(client.try_commit(&committer, &hash).is_err());
    assert!(!client.is_committed(&hash));
}

#[test]
fn reveal_requires_the_stored_committer_auth() {
    let env = Env::default();
    env.mock_all_auths();
    let committer = Address::generate(&env);
    let (_, client) = register(&env);
    let hash = hash_of(&env, "INV-42");
    client.commit(&committer, &hash);

    // Drop every authorization; a reveal without the committer must fail.
    env.mock_auths(&[]);
    assert!(client
        .try_reveal(&String::from_str(&env, "INV-42"))
        .is_err());
    assert!(client.is_committed(&hash));
}

#[test]
fn cancel_requires_the_stored_committer_auth() {
    let env = Env::default();
    env.mock_all_auths();
    let committer = Address::generate(&env);
    let stranger = Address::generate(&env);
    let (_, client) = register(&env);
    let hash = hash_of(&env, "INV-42");
    client.commit(&committer, &hash);

    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "cancel",
            args: (hash.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);

    assert!(client.try_cancel(&hash).is_err());
    assert!(client.is_committed(&hash));
}

#[test]
fn expired_commitments_reject_reveal_and_can_be_cleared_by_anyone() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(10);
    let committer = Address::generate(&env);
    let (_, client) = register(&env);
    let hash = hash_of(&env, "INV-42");
    client.commit(&committer, &hash);

    let expires_at = client.commitment(&hash).unwrap().expires_at;
    assert_eq!(expires_at, 10 + COMMITMENT_TTL_LEDGERS);

    env.ledger().set_sequence_number(expires_at);
    let outer = client
        .try_reveal(&String::from_str(&env, "INV-42"))
        .expect_err("post-expiry reveal must fail cleanly");
    assert_eq!(outer, Ok(Error::Expired));
    assert!(client.is_committed(&hash));

    // Anyone can clear an expired commitment: no authorization mocked.
    env.mock_auths(&[]);
    assert!(client.clear_expired(&hash));
    assert!(!client.is_committed(&hash));
    assert_eq!(client.pending_count(), 0);
    assert!(!client.clear_expired(&hash));
}

#[test]
fn clear_expired_refuses_an_active_commitment() {
    let env = Env::default();
    env.mock_all_auths();
    let committer = Address::generate(&env);
    let (_, client) = register(&env);
    let hash = hash_of(&env, "INV-42");
    client.commit(&committer, &hash);

    assert!(!client.clear_expired(&hash));
    assert!(client.is_committed(&hash));
}

#[test]
fn commitment_has_persistent_entry_with_extended_ttl() {
    // Production retention: 30 days renew threshold, 90 days extension.
    assert_eq!(TTL_THRESHOLD, 30 * 17_280);
    assert_eq!(TTL_LEDGERS, 90 * 17_280);
    const {
        assert!(TTL_LEDGERS <= 6_312_000);
        assert!(TTL_LEDGERS > COMMITMENT_TTL_LEDGERS);
    }

    let env = Env::default();
    env.mock_all_auths();
    let committer = Address::generate(&env);
    let (contract_id, client) = register(&env);
    let hash = hash_of(&env, "INV-42");
    client.commit(&committer, &hash);

    env.as_contract(&contract_id, || {
        let key = DataKey::Commitment(hash.clone());
        assert!(env.storage().persistent().has(&key));
        let ttl = env.storage().persistent().get_ttl(&key);
        assert!(ttl >= TTL_LEDGERS);
    });
}
