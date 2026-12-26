//! Negative auth tests (explicit mocking), per-owner isolation, automatic
//! bounded pruning, and TTL assertions (issue #1255).

use sliding_window_counter::{
    DataKey, SlidingWindowCounter, SlidingWindowCounterClient, MAX_RECORDS, TTL_LEDGERS,
    TTL_THRESHOLD,
};
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, MockAuth, MockAuthInvoke},
    Address, Env, IntoVal,
};

fn register(env: &Env) -> (Address, SlidingWindowCounterClient<'static>) {
    let contract_id = env.register(SlidingWindowCounter, ());
    let client = SlidingWindowCounterClient::new(env, &contract_id);
    (contract_id, client)
}

#[test]
fn record_requires_owner_auth() {
    let env = Env::default();
    let owner = Address::generate(&env);
    let stranger = Address::generate(&env);
    let (_, client) = register(&env);

    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "record",
            args: (owner.clone(), 100u32).into_val(&env),
            sub_invokes: &[],
        },
    }]);

    assert!(client.try_record(&owner, &100).is_err());
    assert_eq!(client.total(&owner), 0);
}

#[test]
fn prune_and_clear_require_owner_auth() {
    let env = Env::default();
    let owner = Address::generate(&env);
    let (_, client) = register(&env);

    env.mock_all_auths();
    client.record(&owner, &100);

    env.mock_auths(&[]);
    assert!(client.try_prune(&owner, &200, &10).is_err());
    assert!(client.try_clear(&owner).is_err());
    assert_eq!(client.total(&owner), 1);
}

#[test]
fn counters_are_scoped_per_owner() {
    let env = Env::default();
    env.mock_all_auths();
    let alice = Address::generate(&env);
    let bob = Address::generate(&env);
    let (_, client) = register(&env);

    assert_eq!(client.record(&alice, &100), 1);
    assert_eq!(client.record(&bob, &100), 1);
    assert_eq!(client.record(&alice, &101), 2);
    assert_eq!(client.total(&alice), 2);
    assert_eq!(client.total(&bob), 1);
}

#[test]
fn history_is_bounded_and_auto_prunes_including_the_at_bound_record() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let (_, client) = register(&env);

    for ledger in 0..(MAX_RECORDS + 5) {
        client.record(&owner, &ledger);
    }

    let last_ledger = MAX_RECORDS + 4;
    assert_eq!(client.total(&owner), MAX_RECORDS);
    // The oldest five records (0..=4) including the record that sat exactly
    // at the previous MAX_RECORDS bound were pruned automatically.
    assert_eq!(
        client.count_in_window(&owner, &last_ledger, &(MAX_RECORDS + 10)),
        MAX_RECORDS
    );
    assert_eq!(
        client.count_in_window(&owner, &last_ledger, &MAX_RECORDS),
        MAX_RECORDS
    );
    assert_eq!(client.count_in_window(&owner, &last_ledger, &5), 5);
}

#[test]
fn at_bound_window_record_is_kept_not_pruned() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let (_, client) = register(&env);
    client.record(&owner, &91);
    client.record(&owner, &90);

    // 91 is exactly at the window start for window 10 ending at 100.
    assert_eq!(client.prune(&owner, &100, &10), 1);
    assert_eq!(client.total(&owner), 1);
    assert_eq!(client.count_in_window(&owner, &100, &10), 1);
}

#[test]
fn records_are_persistent_and_ttl_is_extended() {
    // Production retention: 30 days renew threshold, 90 days extension,
    // inside the network's 6,312,000-ledger max_entry_ttl.
    assert_eq!(TTL_THRESHOLD, 30 * 17_280);
    assert_eq!(TTL_LEDGERS, 90 * 17_280);
    const {
        assert!(TTL_LEDGERS <= 6_312_000);
    }

    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let (contract_id, client) = register(&env);
    client.record(&owner, &100);

    env.as_contract(&contract_id, || {
        let key = DataKey::Records(owner.clone());
        assert!(env.storage().persistent().has(&key));
        let ttl = env.storage().persistent().get_ttl(&key);
        assert!(ttl >= TTL_LEDGERS);
    });
}
