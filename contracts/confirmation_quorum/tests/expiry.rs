mod common;

use common::{action, setup_two_of_three};
use confirmation_quorum::ActionKind;
use soroban_sdk::{testutils::Ledger as _, Env};

#[test]
fn a_confirmation_is_ignored_after_the_validity_period() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(100);
    let (client, admin, first, second, _third) = setup_two_of_three(&env);
    let action = action(&env, 1, ActionKind::Release, 500);

    client.set_validity_period(&admin, &10);
    client.confirm(&first, &action);
    client.confirm(&second, &action);
    assert!(client.is_confirmed(&action));

    // Still valid through given_ledger + validity (110 inclusive).
    env.ledger().set_sequence_number(110);
    assert!(client.has_confirmed(&first, &action));
    assert!(client.is_confirmed(&action));
    assert_eq!(client.confirmation_count(&action), 2);

    // Just after the validity window both confirmations are ignored.
    env.ledger().set_sequence_number(111);
    assert!(!client.has_confirmed(&first, &action));
    assert_eq!(client.confirmation_count(&action), 0);
    assert!(!client.is_confirmed(&action));
    assert_eq!(client.confirmations_needed(&action), 2);
}

#[test]
fn a_confirmation_given_before_expiry_and_used_after_does_not_count() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(50);
    let (client, admin, first, second, _third) = setup_two_of_three(&env);
    let action = action(&env, 2, ActionKind::Refund, 100);

    client.set_validity_period(&admin, &5);
    client.confirm(&first, &action);
    env.ledger().set_sequence_number(56);
    client.confirm(&second, &action);

    // First confirmation expired at ledger 56, second is still active.
    assert!(!client.has_confirmed(&first, &action));
    assert!(client.has_confirmed(&second, &action));
    assert_eq!(client.confirmation_count(&action), 1);
    assert!(!client.is_confirmed(&action));
}

#[test]
fn an_expired_observer_can_confirm_again() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(10);
    let (client, admin, first, _second, _third) = setup_two_of_three(&env);
    let action = action(&env, 3, ActionKind::Release, 100);

    client.set_validity_period(&admin, &3);
    client.confirm(&first, &action);
    env.ledger().set_sequence_number(14);
    assert!(!client.has_confirmed(&first, &action));

    client.confirm(&first, &action);
    assert!(client.has_confirmed(&first, &action));
    assert_eq!(client.confirmation_count(&action), 1);
}

#[test]
fn validity_period_change_applies_to_existing_confirmations() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(20);
    let (client, admin, first, _second, _third) = setup_two_of_three(&env);
    let action = action(&env, 4, ActionKind::Release, 100);

    client.set_validity_period(&admin, &5);
    client.confirm(&first, &action);
    env.ledger().set_sequence_number(26);
    assert!(!client.has_confirmed(&first, &action));

    client.set_validity_period(&admin, &10);
    assert!(client.has_confirmed(&first, &action));
}
