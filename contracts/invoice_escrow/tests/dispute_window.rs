mod common;

use common::{deploy_all, key};
use dispute_flag::{DisputeOutcome, MAX_DISPUTE_DURATION};
use invoice_escrow::{EscrowError, EscrowState, DISPUTE_WINDOW_SECS};
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env,
};

fn setup_token(env: &Env, payer: &Address, amount: i128) -> Address {
    let admin = Address::generate(env);
    let token_address = env.register_stellar_asset_contract_v2(admin).address();
    StellarAssetClient::new(env, &token_address).mint(payer, &amount);
    token_address
}

fn evidence(env: &Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, &[seed; 32])
}

#[test]
fn release_waits_for_dispute_window_and_is_blocked_by_open_dispute() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let h = deploy_all(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 1);
    let amount = 1_000_i128;
    let token_address = setup_token(&env, &payer, amount);
    let token = TokenClient::new(&env, &token_address);

    h.escrow.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000_000,
        &0,
    );
    h.escrow.fund(&payer, &invoice_key, &amount);

    let record = h.dispute.record(&invoice_key).unwrap();
    assert_eq!(record.escrow, h.escrow_id);
    assert_eq!(record.paid_at, 1_000);
    assert_eq!(record.window_secs, DISPUTE_WINDOW_SECS);
    assert!(!h.dispute.is_finalizable(&invoice_key));
    assert_eq!(
        h.escrow.try_release(&invoice_key).unwrap_err().unwrap(),
        EscrowError::DisputeNotFinalizable
    );

    // The window is inclusive: at exactly deadline the flag is still allowed
    // and release is still blocked.
    let deadline = 1_000 + DISPUTE_WINDOW_SECS;
    env.ledger().set_timestamp(deadline);
    assert!(!h.dispute.is_finalizable(&invoice_key));
    assert_eq!(
        h.escrow.try_release(&invoice_key).unwrap_err().unwrap(),
        EscrowError::DisputeNotFinalizable
    );
    h.dispute
        .flag_dispute(&invoice_key, &payer, &evidence(&env, 1));
    assert_eq!(
        h.dispute
            .try_flag_dispute(&invoice_key, &payer, &evidence(&env, 2)),
        Err(Ok(dispute_flag::Error::AlreadyDisputed))
    );

    env.ledger().set_timestamp(deadline + 1);
    assert!(!h.dispute.is_finalizable(&invoice_key));
    assert_eq!(
        h.escrow.try_release(&invoice_key).unwrap_err().unwrap(),
        EscrowError::DisputeNotFinalizable
    );
    assert_eq!(token.balance(&seller), 0);
    assert_eq!(token.balance(&h.escrow_id), amount);
    let escrow_record = h.escrow.invoice(&invoice_key).unwrap();
    assert_eq!(escrow_record.state, EscrowState::Funded);
}

#[test]
fn release_succeeds_after_window_closes_without_dispute() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let h = deploy_all(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 2);
    let amount = 500_i128;
    let token_address = setup_token(&env, &payer, amount);
    let token = TokenClient::new(&env, &token_address);

    h.escrow.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000_000,
        &0,
    );
    h.escrow.fund(&payer, &invoice_key, &amount);
    assert_eq!(
        h.escrow.try_release(&invoice_key).unwrap_err().unwrap(),
        EscrowError::DisputeNotFinalizable
    );

    env.ledger().set_timestamp(1_000 + DISPUTE_WINDOW_SECS + 1);
    assert!(h.dispute.is_finalizable(&invoice_key));
    h.escrow.release(&invoice_key);
    assert_eq!(token.balance(&seller), amount);
    assert_eq!(
        h.escrow.invoice(&invoice_key).unwrap().state,
        EscrowState::Released
    );
    assert_eq!(
        h.escrow.try_release(&invoice_key).unwrap_err().unwrap(),
        EscrowError::InvalidState
    );
}

#[test]
fn flag_window_rejects_late_flags_and_non_contributors() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let h = deploy_all(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let stranger = Address::generate(&env);
    let invoice_key = key(&env, 3);
    let amount = 100_i128;
    let token_address = setup_token(&env, &payer, amount);

    h.escrow.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000_000,
        &0,
    );
    h.escrow.fund(&payer, &invoice_key, &amount);

    assert_eq!(
        h.dispute
            .try_flag_dispute(&invoice_key, &stranger, &evidence(&env, 3)),
        Err(Ok(dispute_flag::Error::NotContributor))
    );
    env.ledger().set_timestamp(1_000 + DISPUTE_WINDOW_SECS + 1);
    assert_eq!(
        h.dispute
            .try_flag_dispute(&invoice_key, &payer, &evidence(&env, 4)),
        Err(Ok(dispute_flag::Error::WindowClosed))
    );
}

#[test]
fn resolver_can_settle_release_to_seller() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let h = deploy_all(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 4);
    let amount = 600_i128;
    let token_address = setup_token(&env, &payer, amount);
    let token = TokenClient::new(&env, &token_address);

    h.escrow.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000_000,
        &0,
    );
    h.escrow.fund(&payer, &invoice_key, &amount);
    h.dispute
        .flag_dispute(&invoice_key, &payer, &evidence(&env, 5));
    assert_eq!(env.events().all().events().len(), 1);

    h.dispute
        .resolve_dispute(&invoice_key, &DisputeOutcome::ReleaseToSeller);
    assert_eq!(token.balance(&seller), amount);
    assert_eq!(token.balance(&h.escrow_id), 0);
    assert_eq!(
        h.escrow.invoice(&invoice_key).unwrap().state,
        EscrowState::Released
    );
    let record = h.dispute.record(&invoice_key).unwrap();
    assert!(record.resolved);
    assert_eq!(record.evidence_hash, Some(evidence(&env, 5)));
    assert_eq!(record.outcome, DisputeOutcome::ReleaseToSeller);
    assert_eq!(
        h.dispute.outcome(&invoice_key),
        Some(DisputeOutcome::ReleaseToSeller)
    );
}

#[test]
fn resolver_can_settle_refund_to_payers() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let h = deploy_all(&env);
    let seller = Address::generate(&env);
    let payer_a = Address::generate(&env);
    let payer_b = Address::generate(&env);
    let invoice_key = key(&env, 5);
    let amount = 1_000_i128;
    let token_address = setup_token(&env, &payer_a, 400);
    let sac = StellarAssetClient::new(&env, &token_address);
    sac.mint(&payer_b, &600);
    let token = TokenClient::new(&env, &token_address);

    h.escrow.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000_000,
        &0,
    );
    h.escrow.fund(&payer_a, &invoice_key, &400);
    h.escrow.fund(&payer_b, &invoice_key, &600);
    h.dispute
        .flag_dispute(&invoice_key, &payer_b, &evidence(&env, 6));

    h.dispute
        .resolve_dispute(&invoice_key, &DisputeOutcome::RefundToPayers);
    assert_eq!(token.balance(&payer_a), 400);
    assert_eq!(token.balance(&payer_b), 600);
    assert_eq!(token.balance(&seller), 0);
    assert_eq!(
        h.escrow.invoice(&invoice_key).unwrap().state,
        EscrowState::Refunded
    );
}

#[test]
fn split_outcome_assigns_floor_to_seller_and_remainder_to_payers() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let h = deploy_all(&env);
    let seller = Address::generate(&env);
    let payer_a = Address::generate(&env);
    let payer_b = Address::generate(&env);
    let invoice_key = key(&env, 6);
    let amount = 100_i128;
    let token_address = setup_token(&env, &payer_a, 50);
    let sac = StellarAssetClient::new(&env, &token_address);
    sac.mint(&payer_b, &50);
    let token = TokenClient::new(&env, &token_address);

    h.escrow.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000_000,
        &0,
    );
    h.escrow.fund(&payer_a, &invoice_key, &50);
    h.escrow.fund(&payer_b, &invoice_key, &50);
    h.dispute
        .flag_dispute(&invoice_key, &payer_a, &evidence(&env, 7));

    // 33.33% of 100 is 33 for the seller; 67 to payers is 33 + 34, with the
    // single-stroop rounding remainder assigned to the last contributor.
    h.dispute
        .resolve_dispute(&invoice_key, &DisputeOutcome::Split(3_333));
    assert_eq!(token.balance(&seller), 33);
    assert_eq!(token.balance(&payer_a), 33);
    assert_eq!(token.balance(&payer_b), 34);
    assert_eq!(token.balance(&h.escrow_id), 0);
}

#[test]
fn invalid_split_share_is_rejected_by_dispute_and_escrow() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let h = deploy_all(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 7);
    let amount = 100_i128;
    let token_address = setup_token(&env, &payer, amount);

    h.escrow.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000_000,
        &0,
    );
    h.escrow.fund(&payer, &invoice_key, &amount);
    h.dispute
        .flag_dispute(&invoice_key, &payer, &evidence(&env, 8));
    assert_eq!(
        h.dispute
            .try_resolve_dispute(&invoice_key, &DisputeOutcome::Split(10_001)),
        Err(Ok(dispute_flag::Error::InvalidOutcome))
    );
    assert_eq!(
        h.escrow
            .try_settle_dispute(&invoice_key, &DisputeOutcome::Split(10_001))
            .unwrap_err()
            .unwrap(),
        EscrowError::InvalidOutcome
    );
}

#[test]
fn timed_out_dispute_allows_contributors_to_reclaim() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let h = deploy_all(&env);
    let seller = Address::generate(&env);
    let payer_a = Address::generate(&env);
    let payer_b = Address::generate(&env);
    let invoice_key = key(&env, 8);
    let amount = 100_i128;
    let token_address = setup_token(&env, &payer_a, 40);
    let sac = StellarAssetClient::new(&env, &token_address);
    sac.mint(&payer_b, &60);
    let token = TokenClient::new(&env, &token_address);

    h.escrow.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000_000,
        &0,
    );
    h.escrow.fund(&payer_a, &invoice_key, &40);
    h.escrow.fund(&payer_b, &invoice_key, &60);
    env.ledger().set_timestamp(1_100);
    h.dispute
        .flag_dispute(&invoice_key, &payer_a, &evidence(&env, 9));

    assert!(!h.dispute.is_dispute_timed_out(&invoice_key));
    assert_eq!(
        h.escrow
            .try_reclaim(&payer_a, &invoice_key)
            .unwrap_err()
            .unwrap(),
        EscrowError::InvalidState
    );

    env.ledger().set_timestamp(1_100 + MAX_DISPUTE_DURATION);
    assert!(!h.dispute.is_dispute_timed_out(&invoice_key));
    env.ledger().set_timestamp(1_100 + MAX_DISPUTE_DURATION + 1);
    assert!(h.dispute.is_dispute_timed_out(&invoice_key));

    h.escrow.reclaim(&payer_a, &invoice_key);
    assert_eq!(token.balance(&payer_a), 40);
    assert_eq!(h.escrow.invoice(&invoice_key).unwrap().funded, 60);
    h.escrow.reclaim(&payer_b, &invoice_key);
    assert_eq!(token.balance(&payer_b), 60);
    let record = h.escrow.invoice(&invoice_key).unwrap();
    assert_eq!(record.funded, 0);
    assert_eq!(record.state, EscrowState::Refunded);
    assert_eq!(token.balance(&h.escrow_id), 0);
}

#[test]
fn direct_settle_dispute_needs_the_dispute_contract_authorization() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let h = deploy_all(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 9);
    let amount = 100_i128;
    let token_address = setup_token(&env, &payer, amount);
    let token = TokenClient::new(&env, &token_address);

    h.escrow.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000_000,
        &0,
    );
    h.escrow.fund(&payer, &invoice_key, &amount);
    h.dispute
        .flag_dispute(&invoice_key, &payer, &evidence(&env, 10));

    env.set_auths(&[]);
    assert!(h
        .escrow
        .try_settle_dispute(&invoice_key, &DisputeOutcome::ReleaseToSeller)
        .is_err());
    assert_eq!(
        h.escrow.invoice(&invoice_key).unwrap().state,
        EscrowState::Funded
    );
    assert_eq!(token.balance(&seller), 0);
    assert_eq!(token.balance(&h.escrow_id), amount);
}

#[test]
fn wrong_dispute_contract_address_fails_registration_without_keeping_funds() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 10);
    let amount = 100_i128;
    let token_address = setup_token(&env, &payer, amount);
    let token = TokenClient::new(&env, &token_address);

    // Point the escrow at the token contract instead of a dispute contract.
    let escrow_id = env.register(invoice_escrow::InvoiceEscrow, (token_address.clone(),));
    let escrow = invoice_escrow::InvoiceEscrowClient::new(&env, &escrow_id);
    escrow.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000_000,
        &0,
    );
    assert!(escrow.try_fund(&payer, &invoice_key, &amount).is_err());
    let record = escrow.invoice(&invoice_key).unwrap();
    assert_eq!(record.state, EscrowState::Open);
    assert_eq!(record.funded, 0);
    assert_eq!(token.balance(&payer), amount);
    assert_eq!(token.balance(&escrow_id), 0);
}

#[test]
fn resolver_rotation_is_two_step() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let h = deploy_all(&env);
    let new_resolver = Address::generate(&env);

    assert_eq!(h.dispute.resolver(), h.resolver);
    assert_eq!(h.dispute.pending_resolver(), None);

    // Accepting before any proposal fails.
    assert_eq!(
        h.dispute.try_accept_resolver(&new_resolver),
        Err(Ok(dispute_flag::Error::NoPendingResolver))
    );

    h.dispute.propose_resolver(&new_resolver);
    assert_eq!(h.dispute.pending_resolver(), Some(new_resolver.clone()));
    assert_eq!(h.dispute.resolver(), h.resolver);

    let wrong = Address::generate(&env);
    assert_eq!(
        h.dispute.try_accept_resolver(&wrong),
        Err(Ok(dispute_flag::Error::ResolverMismatch))
    );

    h.dispute.accept_resolver(&new_resolver);
    assert_eq!(h.dispute.resolver(), new_resolver);
    assert_eq!(h.dispute.pending_resolver(), None);
}

#[test]
fn explicit_signers_authorize_cross_contract_registration_and_settlement() {
    use invoice_escrow::EscrowRecord;
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    use soroban_sdk::IntoVal;

    let env = Env::default();
    env.ledger().set_timestamp(1_000);
    let h = deploy_all(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 11);
    let amount = 100_i128;
    let admin = Address::generate(&env);
    let token_address = env.register_stellar_asset_contract_v2(admin).address();
    env.mock_all_auths();
    StellarAssetClient::new(&env, &token_address).mint(&payer, &amount);
    env.set_auths(&[]);
    let token = TokenClient::new(&env, &token_address);

    h.escrow
        .mock_auths(&[MockAuth {
            address: &seller,
            invoke: &MockAuthInvoke {
                contract: &h.escrow_id,
                fn_name: "create",
                args: (
                    &seller,
                    &invoice_key,
                    &token_address,
                    &amount,
                    &10_000_000_u64,
                    &0_u64,
                )
                    .into_val(&env),
                sub_invokes: &[],
            },
        }])
        .create(
            &seller,
            &invoice_key,
            &token_address,
            &amount,
            &10_000_000,
            &0,
        );

    // Only the payer signs; the dispute registration must be authorized by the
    // escrow's own address in the call stack.
    let token_fund = MockAuthInvoke {
        contract: &token_address,
        fn_name: "transfer",
        args: (&payer, &h.escrow_id, &amount).into_val(&env),
        sub_invokes: &[],
    };
    h.escrow
        .mock_auths(&[MockAuth {
            address: &payer,
            invoke: &MockAuthInvoke {
                contract: &h.escrow_id,
                fn_name: "fund",
                args: (&payer, &invoice_key, &amount).into_val(&env),
                sub_invokes: &[token_fund],
            },
        }])
        .fund(&payer, &invoice_key, &amount);
    let record: EscrowRecord = h.escrow.invoice(&invoice_key).unwrap();
    assert_eq!(record.state, EscrowState::Funded);
    assert!(h.dispute.record(&invoice_key).is_some());

    h.dispute
        .mock_auths(&[MockAuth {
            address: &payer,
            invoke: &MockAuthInvoke {
                contract: &h.dispute_id,
                fn_name: "flag_dispute",
                args: (&invoice_key, &payer, &evidence(&env, 11)).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .flag_dispute(&invoice_key, &payer, &evidence(&env, 11));

    h.dispute
        .mock_auths(&[MockAuth {
            address: &h.resolver,
            invoke: &MockAuthInvoke {
                contract: &h.dispute_id,
                fn_name: "resolve_dispute",
                args: (&invoice_key, &DisputeOutcome::ReleaseToSeller).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .resolve_dispute(&invoice_key, &DisputeOutcome::ReleaseToSeller);
    assert_eq!(token.balance(&seller), amount);
}

#[test]
fn third_party_cannot_squat_the_invoice_key_in_the_dispute_contract() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let h = deploy_all(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let squatter = Address::generate(&env);
    let invoice_key = key(&env, 77);
    let amount = 1_000_i128;
    let token_address = setup_token(&env, &payer, amount);

    h.escrow.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000_000,
        &0,
    );

    // Before funding completes, a third party tries to register the key.
    assert_eq!(
        h.dispute
            .try_register_invoice(&squatter, &invoice_key, &1_000, &DISPUTE_WINDOW_SECS),
        Err(Ok(dispute_flag::Error::UnknownEscrow))
    );
    assert!(h.dispute.record(&invoice_key).is_none());

    // Full funding still succeeds and the record points at the escrow.
    h.escrow.fund(&payer, &invoice_key, &amount);
    assert_eq!(
        h.escrow.invoice(&invoice_key).unwrap().state,
        EscrowState::Funded
    );
    assert_eq!(h.dispute.record(&invoice_key).unwrap().escrow, h.escrow_id);
}
