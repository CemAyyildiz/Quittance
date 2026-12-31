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

#[test]
fn third_party_cannot_register_an_invoice_key_first() {
    let h = setup();
    h.env.mock_all_auths();
    let client = h.client();
    let squatter = h.env.register(common::MockEscrow, ());

    // A third party tries to take the key in its own name before the escrow.
    assert_eq!(
        client.try_register_invoice(&squatter, &h.invoice_key, &990, &20),
        Err(Ok(Error::UnknownEscrow))
    );
    assert!(client.record(&h.invoice_key).is_none());

    // The bound escrow still registers the key and owns the record.
    client.register_invoice(&h.escrow, &h.invoice_key, &990, &20);
    assert_eq!(client.record(&h.invoice_key).unwrap().escrow, h.escrow);
}

#[test]
fn registration_needs_the_bound_escrow_to_authorize() {
    let h = setup();
    // No authorization is mocked: naming the bound escrow is not enough.
    assert!(h
        .client()
        .try_register_invoice(&h.escrow, &h.invoice_key, &990, &20)
        .is_err());
    assert!(h.client().record(&h.invoice_key).is_none());
}

#[test]
fn escrow_binding_is_resolver_only_and_set_once() {
    use dispute_flag::{DisputeFlag, DisputeFlagClient};

    let env = soroban_sdk::Env::default();
    let resolver = Address::generate(&env);
    let contract_id = env.register(DisputeFlag, (resolver.clone(),));
    let client = DisputeFlagClient::new(&env, &contract_id);
    let escrow = env.register(common::MockEscrow, ());
    let other = env.register(common::MockEscrow, ());
    let key = common::invoice_key(&env, "invoice_1");

    // Nothing can be registered before an escrow is bound.
    env.mock_all_auths();
    assert_eq!(
        client.try_register_invoice(&escrow, &key, &0, &20),
        Err(Ok(Error::EscrowNotConfigured))
    );

    // Binding needs the resolver's authorization.
    env.set_auths(&[]);
    assert!(client.try_set_escrow(&other).is_err());
    assert_eq!(client.escrow(), None);

    env.mock_all_auths();
    client.set_escrow(&escrow);
    assert_eq!(env.auths()[0].0, resolver);
    assert_eq!(client.escrow(), Some(escrow.clone()));
    assert_eq!(
        client.try_set_escrow(&other),
        Err(Ok(Error::EscrowAlreadySet))
    );
    assert_eq!(client.escrow(), Some(escrow));
}
