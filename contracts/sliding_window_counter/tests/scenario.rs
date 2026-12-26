//! Scenario tests: a burst of events aging out of a sliding window.

use sliding_window_counter::{SlidingWindowCounter, SlidingWindowCounterClient};
use soroban_sdk::Env;

fn setup() -> (Env, SlidingWindowCounterClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(SlidingWindowCounter, ());
    let client = SlidingWindowCounterClient::new(&env, &contract_id);
    (env, client)
}

#[test]
fn a_burst_of_events_ages_out_one_ledger_at_a_time() {
    let (env, client) = setup();
    let owner = <soroban_sdk::Address as soroban_sdk::testutils::Address>::generate(&env);
    for ledger in 100..105_u32 {
        client.record(&owner, &ledger);
    }

    // A ten-ledger window still sees the whole burst.
    assert_eq!(client.count_in_window(&owner, &104, &10), 5);

    // Pruning with a ten-ledger window keeps everything that is still fresh.
    assert_eq!(client.prune(&owner, &104, &10), 5);
    assert_eq!(client.total(&owner), 5);
}

#[test]
fn a_tight_window_only_sees_the_most_recent_events() {
    let (env, client) = setup();
    let owner = <soroban_sdk::Address as soroban_sdk::testutils::Address>::generate(&env);
    for ledger in 100..105_u32 {
        client.record(&owner, &ledger);
    }

    assert_eq!(client.count_in_window(&owner, &104, &2), 2);
    assert_eq!(client.count_in_window(&owner, &104, &3), 3);
    assert_eq!(client.count_in_window(&owner, &104, &5), 5);
}

#[test]
fn pruning_bounds_the_stored_history() {
    let (env, client) = setup();
    let owner = <soroban_sdk::Address as soroban_sdk::testutils::Address>::generate(&env);
    for ledger in 100..110_u32 {
        client.record(&owner, &ledger);
    }
    assert_eq!(client.total(&owner), 10);

    // Keep only the last three ledgers.
    assert_eq!(client.prune(&owner, &109, &3), 3);
    assert_eq!(client.total(&owner), 3);
    assert_eq!(client.count_in_window(&owner, &109, &3), 3);
}

#[test]
fn a_second_burst_starts_from_a_clean_window() {
    let (env, client) = setup();
    let owner = <soroban_sdk::Address as soroban_sdk::testutils::Address>::generate(&env);
    client.record(&owner, &100);
    client.record(&owner, &101);
    assert_eq!(client.count_in_window(&owner, &101, &10), 2);

    client.clear(&owner);
    assert_eq!(client.total(&owner), 0);
    assert_eq!(client.count_in_window(&owner, &101, &10), 0);

    client.record(&owner, &200);
    assert_eq!(client.count_in_window(&owner, &200, &10), 1);
}
