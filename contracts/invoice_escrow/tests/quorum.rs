mod common;

use common::{deploy, key};
use confirmation_quorum::{
    ActionDescriptor, ActionKind, ConfirmationQuorum, ConfirmationQuorumClient,
};
use invoice_escrow::{EscrowState, DISPUTE_WINDOW_SECS};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env,
};

fn setup_quorum(env: &Env) -> (Address, ConfirmationQuorumClient<'_>, Address, Address) {
    let quorum_id = env.register(ConfirmationQuorum, ());
    let quorum = ConfirmationQuorumClient::new(env, &quorum_id);
    let admin = Address::generate(env);
    let first = Address::generate(env);
    let second = Address::generate(env);
    env.mock_all_auths();
    quorum.initialize(
        &admin,
        &soroban_sdk::vec![env, first.clone(), second.clone()],
        &2,
    );
    (quorum_id, quorum, first, second)
}

#[test]
fn release_fails_with_one_of_two_confirmations_and_succeeds_with_two() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let (quorum_id, quorum, first, second) = setup_quorum(&env);

    let escrow = deploy(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 1);
    let amount = 1_000_i128;
    let token_address = {
        let admin = Address::generate(&env);
        let address = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        StellarAssetClient::new(&env, &address).mint(&payer, &amount);
        address
    };

    let _ = escrow.try_create(&seller, &invoice_key, &token_address, &amount, &10_000, &0);
    escrow.set_quorum(&invoice_key, &Some(quorum_id.clone()));
    let _ = escrow.try_fund(&payer, &invoice_key, &amount);
    // The quorum cannot change once funding started.
    assert_eq!(
        escrow
            .try_set_quorum(&invoice_key, &None)
            .unwrap_err()
            .unwrap(),
        invoice_escrow::EscrowError::InvalidState
    );

    // No confirmations yet.
    assert_eq!(
        escrow.try_release(&invoice_key).unwrap_err().unwrap(),
        invoice_escrow::EscrowError::QuorumNotConfirmed
    );

    let release_action = ActionDescriptor {
        escrow: escrow.address.clone(),
        invoice_key: invoice_key.clone(),
        action: ActionKind::Release,
        amount,
    };
    quorum.confirm(&first, &release_action);

    // One of two confirmations is not enough.
    assert_eq!(
        escrow.try_release(&invoice_key).unwrap_err().unwrap(),
        invoice_escrow::EscrowError::QuorumNotConfirmed
    );

    quorum.confirm(&second, &release_action);
    env.ledger().set_timestamp(1_000 + DISPUTE_WINDOW_SECS + 1);
    let _ = escrow.try_release(&invoice_key);

    let record = escrow.invoice(&invoice_key).unwrap();
    assert_eq!(record.state, EscrowState::Released);

    let token = TokenClient::new(&env, &token_address);
    assert_eq!(token.balance(&seller), amount);
    assert_eq!(token.balance(&escrow.address), 0);
}

#[test]
fn refund_requires_refund_confirmations_not_release_confirmations() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let (quorum_id, quorum, first, second) = setup_quorum(&env);

    let escrow = deploy(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 2);
    let amount = 500_i128;
    let token_address = {
        let admin = Address::generate(&env);
        let address = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        StellarAssetClient::new(&env, &address).mint(&payer, &amount);
        address
    };

    let _ = escrow.try_create_with_quorum(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000,
        &0,
        &Some(quorum_id.clone()),
    );
    let _ = escrow.try_fund(&payer, &invoice_key, &amount);

    // Release confirmations do not authorize a refund.
    let release_action = ActionDescriptor {
        escrow: escrow.address.clone(),
        invoice_key: invoice_key.clone(),
        action: ActionKind::Release,
        amount,
    };
    quorum.confirm(&first, &release_action);
    quorum.confirm(&second, &release_action);
    assert_eq!(
        escrow.try_refund(&invoice_key).unwrap_err().unwrap(),
        invoice_escrow::EscrowError::QuorumNotConfirmed
    );

    let refund_action = ActionDescriptor {
        escrow: escrow.address.clone(),
        invoice_key: invoice_key.clone(),
        action: ActionKind::Refund,
        amount,
    };
    quorum.confirm(&first, &refund_action);
    quorum.confirm(&second, &refund_action);
    let _ = escrow.try_refund(&invoice_key);

    let token = TokenClient::new(&env, &token_address);
    assert_eq!(token.balance(&payer), amount);
    assert_eq!(
        escrow.invoice(&invoice_key).unwrap().state,
        EscrowState::Refunded
    );
}

#[test]
fn quorum_action_reference_is_bound_to_escrow_invoice_amount_and_kind() {
    let env = Env::default();
    let escrow = deploy(&env);
    let other_escrow = deploy(&env);
    let invoice_key = key(&env, 3);
    let release = ActionDescriptor {
        escrow: escrow.address.clone(),
        invoice_key: invoice_key.clone(),
        action: ActionKind::Release,
        amount: 100,
    };
    let refund = ActionDescriptor {
        escrow: escrow.address.clone(),
        invoice_key: invoice_key.clone(),
        action: ActionKind::Refund,
        amount: 100,
    };
    let different_amount = ActionDescriptor {
        escrow: escrow.address.clone(),
        invoice_key: invoice_key.clone(),
        action: ActionKind::Release,
        amount: 101,
    };

    let different_escrow = ActionDescriptor {
        escrow: other_escrow.address.clone(),
        invoice_key: invoice_key.clone(),
        action: ActionKind::Release,
        amount: 100,
    };

    let r1 = confirmation_quorum::action_reference(&env, &release);
    let r2 = confirmation_quorum::action_reference(&env, &refund);
    let r3 = confirmation_quorum::action_reference(&env, &different_amount);
    let r4 = confirmation_quorum::action_reference(&env, &different_escrow);

    assert_ne!(r1, r2);
    assert_ne!(r1, r3);
    assert_ne!(r1, r4);
    let _ = BytesN::<32>::from_array(&env, &[0u8; 32]);
}
