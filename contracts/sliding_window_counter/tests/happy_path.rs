//! Happy-path integration tests: recording events and counting them.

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
fn recorded_events_are_counted_in_the_window() {
    let (env, client) = setup();
    let owner = <soroban_sdk::Address as soroban_sdk::testutils::Address>::generate(&env);

    assert_eq!(client.record(&owner, &100), 1);
    assert_eq!(client.record(&owner, &101), 2);
    assert_eq!(client.record(&owner, &102), 3);

    assert_eq!(client.total(&owner), 3);
    assert_eq!(client.count_in_window(&owner, &102, &3), 3);
}

#[test]
fn the_window_slides_forward_with_the_chain() {
    let (env, client) = setup();
    let owner = <soroban_sdk::Address as soroban_sdk::testutils::Address>::generate(&env);
    client.record(&owner, &100);
    client.record(&owner, &101);
    client.record(&owner, &102);

    // A window of two ledgers ending at 102 covers ledgers 101 and 102.
    assert_eq!(client.count_in_window(&owner, &102, &2), 2);

    // Moving the window forward drops the oldest event.
    assert_eq!(client.count_in_window(&owner, &103, &2), 1);
    assert_eq!(client.count_in_window(&owner, &105, &2), 0);
}

#[test]
fn a_window_wider_than_the_history_counts_everything() {
    let (env, client) = setup();
    let owner = <soroban_sdk::Address as soroban_sdk::testutils::Address>::generate(&env);
    client.record(&owner, &1);
    client.record(&owner, &2);

    assert_eq!(client.count_in_window(&owner, &2, &1_000), 2);
    assert_eq!(client.count_in_window(&owner, &2, &u32::MAX), 2);
}
