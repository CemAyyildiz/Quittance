mod common;

use common::{evidence, record, settled_outcome, setup};
use dispute_flag::DisputeOutcome;
use soroban_sdk::testutils::{Events as _, Ledger as _};

#[test]
fn payer_flag_blocks_finalization_until_resolver_resolves() {
    let h = setup();
    let client = h.client();
    let env = &h.env;
    assert!(!client.is_finalizable(&h.invoice_key));

    record(&h, 900, 200);
    // The window runs until 1_100 and has not closed at 1_000.
    assert!(!client.is_finalizable(&h.invoice_key));

    let ev = evidence(env, 7);
    client.flag_dispute(&h.invoice_key, &h.payer, &ev);
    assert_eq!(env.events().all().events().len(), 1);
    assert!(!client.is_finalizable(&h.invoice_key));

    env.ledger().set_timestamp(2_000);
    assert!(!client.is_finalizable(&h.invoice_key));
    env.set_auths(&[]);
    assert!(client
        .try_resolve_dispute(&h.invoice_key, &DisputeOutcome::ReleaseToSeller)
        .is_err());
    assert!(!client.is_finalizable(&h.invoice_key));

    env.mock_all_auths();
    client.resolve_dispute(&h.invoice_key, &DisputeOutcome::Split(4_000));
    assert_eq!(env.events().all().events().len(), 1);
    assert!(client.is_finalizable(&h.invoice_key));
    assert_eq!(
        client.outcome(&h.invoice_key),
        Some(DisputeOutcome::Split(4_000))
    );
    assert_eq!(
        settled_outcome(env, &h.escrow, &h.invoice_key),
        Some(DisputeOutcome::Split(4_000))
    );
}
