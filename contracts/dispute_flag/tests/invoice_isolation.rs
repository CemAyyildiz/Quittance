mod common;

use common::{evidence, invoice_key, register, setup};
use dispute_flag::{DisputeFlagClient, DisputeOutcome};
use soroban_sdk::testutils::Ledger as _;

#[test]
fn dispute_on_one_invoice_does_not_block_another() {
    let h = setup();
    let second = invoice_key(&h.env, "invoice_2");
    h.env.mock_all_auths();
    common::set_contribution(&h.env, &h.escrow, &second, &h.payer, 100);
    register(&h, &h.invoice_key, 900, 200);
    register(&h, &second, 900, 200);
    let client = DisputeFlagClient::new(&h.env, &h.contract_id);

    assert!(client.flag_dispute(&h.invoice_key, &h.payer, &evidence(&h.env, 1)));
    assert!(!client.is_finalizable(&h.invoice_key));
    h.env.ledger().set_timestamp(1_101);
    assert!(client.is_finalizable(&second));

    assert!(client.resolve_dispute(&h.invoice_key, &DisputeOutcome::ReleaseToSeller));
    assert!(client.is_finalizable(&h.invoice_key));
    assert!(client.is_finalizable(&second));
}

#[test]
fn writes_extend_the_record_ttl_and_publish_events() {
    use soroban_sdk::testutils::{Events as _, Ledger as _};

    let h = setup();
    register(&h, &h.invoice_key, 900, 200);
    let client = h.client();
    assert_eq!(h.env.events().all().events().len(), 1);

    client.flag_dispute(&h.invoice_key, &h.payer, &evidence(&h.env, 2));
    assert_eq!(h.env.events().all().events().len(), 1);

    // Age the ledger close to the extended TTL, refresh it, then age past the
    // original 90-day lifetime; the record must still be readable.
    h.env.ledger().with_mut(|ledger| {
        ledger.sequence_number += 70 * 17_280;
    });
    client.extend_ttl(&h.invoice_key);
    client.resolve_dispute(&h.invoice_key, &DisputeOutcome::ReleaseToSeller);
    assert_eq!(h.env.events().all().events().len(), 1);
    h.env.ledger().with_mut(|ledger| {
        ledger.sequence_number += 60 * 17_280;
    });
    assert!(client.record(&h.invoice_key).is_some());
    assert!(client.outcome(&h.invoice_key).is_some());
}
