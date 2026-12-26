mod common;

use common::{evidence, record, set_contribution, setup};
use dispute_flag::{DisputeOutcome, Error};
use soroban_sdk::{testutils::Address as _, Address};

#[test]
fn unknown_invoice_is_rejected() {
    let h = setup();
    h.env.mock_all_auths();
    let client = h.client();
    assert_eq!(
        client.try_flag_dispute(&h.invoice_key, &h.payer, &evidence(&h.env, 1)),
        Err(Ok(Error::PaymentNotFound))
    );
    assert_eq!(
        client.try_resolve_dispute(&h.invoice_key, &DisputeOutcome::ReleaseToSeller),
        Err(Ok(Error::PaymentNotFound))
    );
}

#[test]
fn only_current_contributor_can_flag_and_repeated_actions_fail() {
    let h = setup();
    record(&h, 990, 20);
    let client = h.client();
    let stranger = Address::generate(&h.env);
    assert_eq!(
        client.try_flag_dispute(&h.invoice_key, &stranger, &evidence(&h.env, 2)),
        Err(Ok(Error::NotContributor))
    );
    assert_eq!(
        client.try_resolve_dispute(&h.invoice_key, &DisputeOutcome::ReleaseToSeller),
        Err(Ok(Error::NotDisputed))
    );
    assert!(client.flag_dispute(&h.invoice_key, &h.payer, &evidence(&h.env, 3)));
    assert_eq!(
        client.try_flag_dispute(&h.invoice_key, &h.payer, &evidence(&h.env, 4)),
        Err(Ok(Error::AlreadyDisputed))
    );
    assert!(client.resolve_dispute(&h.invoice_key, &DisputeOutcome::RefundToPayers));
    assert_eq!(
        client.try_resolve_dispute(&h.invoice_key, &DisputeOutcome::RefundToPayers),
        Err(Ok(Error::AlreadyResolved))
    );
    assert_eq!(
        client.try_flag_dispute(&h.invoice_key, &h.payer, &evidence(&h.env, 5)),
        Err(Ok(Error::AlreadyResolved))
    );
}

#[test]
fn contributor_whose_contribution_was_reclaimed_cannot_flag() {
    let h = setup();
    record(&h, 990, 20);
    set_contribution(&h.env, &h.escrow, &h.invoice_key, &h.payer, 0);
    let client = h.client();
    assert_eq!(
        client.try_flag_dispute(&h.invoice_key, &h.payer, &evidence(&h.env, 6)),
        Err(Ok(Error::NotContributor))
    );
}

#[test]
fn invalid_split_share_is_rejected() {
    let h = setup();
    record(&h, 990, 20);
    let client = h.client();
    client.flag_dispute(&h.invoice_key, &h.payer, &evidence(&h.env, 7));
    assert_eq!(
        client.try_resolve_dispute(&h.invoice_key, &DisputeOutcome::Split(10_001)),
        Err(Ok(Error::InvalidOutcome))
    );
    assert_eq!(
        client.try_resolve_dispute(&h.invoice_key, &DisputeOutcome::Split(u32::MAX)),
        Err(Ok(Error::InvalidOutcome))
    );
    h.env.mock_all_auths();
    assert!(client
        .try_resolve_dispute(&h.invoice_key, &DisputeOutcome::Split(0))
        .is_ok());
}

#[test]
fn mutations_need_signer_authorization() {
    let h = setup();
    let client = h.client();
    let ev = evidence(&h.env, 8);
    let next = Address::generate(&h.env);

    // Registering requires the escrow's own authorization.
    assert!(client
        .try_register_invoice(&h.escrow, &h.invoice_key, &990, &20)
        .is_err());
    h.env.mock_all_auths();
    client.register_invoice(&h.escrow, &h.invoice_key, &990, &20);

    // Flagging needs the payer's authorization, not the resolver's.
    h.env.set_auths(&[]);
    assert!(client
        .try_flag_dispute(&h.invoice_key, &h.payer, &ev)
        .is_err());
    h.env.mock_all_auths();
    client.flag_dispute(&h.invoice_key, &h.payer, &ev);

    // Resolving needs the resolver's authorization.
    h.env.set_auths(&[]);
    assert!(client
        .try_resolve_dispute(&h.invoice_key, &DisputeOutcome::ReleaseToSeller)
        .is_err());

    // Proposing and accepting a resolver each require their own signer.
    assert!(client.try_propose_resolver(&next).is_err());
    assert!(client.try_accept_resolver(&next).is_err());
}
