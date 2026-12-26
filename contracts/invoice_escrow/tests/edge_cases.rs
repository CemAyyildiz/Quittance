mod common;

use common::{deploy, key};
use invoice_escrow::{DataKey, EscrowError, EscrowState, DISPUTE_WINDOW_SECS, MAX_CONTRIBUTORS};
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, Events as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, Env,
};

fn setup_token(env: &Env) -> Address {
    let admin = Address::generate(env);
    env.register_stellar_asset_contract_v2(admin).address()
}

fn mint(env: &Env, token_address: &Address, to: &Address, amount: i128) {
    StellarAssetClient::new(env, token_address).mint(to, &amount);
}

fn event_count(env: &Env) -> usize {
    env.events().all().events().len()
}

#[test]
fn funding_at_the_exact_expiry_timestamp_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = deploy(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 20);
    let amount = 100_i128;
    let token_address = setup_token(&env);
    mint(&env, &token_address, &payer, amount);

    client.create(&seller, &invoice_key, &token_address, &amount, &2_000, &0);

    // One second before expiry funding succeeds.
    env.ledger().set_timestamp(1_999);
    client.fund(&payer, &invoice_key, &40);

    // At the expiry timestamp funding is closed (inclusive boundary).
    env.ledger().set_timestamp(2_000);
    assert_eq!(
        client
            .try_fund(&payer, &invoice_key, &10)
            .unwrap_err()
            .unwrap(),
        EscrowError::Expired
    );
    let record = client.invoice(&invoice_key).unwrap();
    assert_eq!(record.funded, 40);
    assert_eq!(record.state, EscrowState::Open);
}

#[test]
fn failed_token_transfer_changes_no_state() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = deploy(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 21);
    let token_address = setup_token(&env);
    // The payer has no token balance, so the token transfer traps.

    client.create(&seller, &invoice_key, &token_address, &100, &2_000, &0);
    let events_before = event_count(&env);

    assert!(client.try_fund(&payer, &invoice_key, &100).is_err());

    let record = client.invoice(&invoice_key).unwrap();
    assert_eq!(record.funded, 0);
    assert_eq!(record.state, EscrowState::Open);
    assert!(record.contributors.is_empty());
    assert_eq!(client.contribution(&invoice_key, &payer), 0);
    assert_eq!(TokenClient::new(&env, &token_address).balance(&payer), 0);
    // The reverted call publishes no event.
    assert_eq!(event_count(&env), 0);
    let _ = events_before;
}

#[test]
fn seller_and_payer_can_be_the_same_address() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = deploy(&env);
    let seller = Address::generate(&env);
    let invoice_key = key(&env, 22);
    let amount = 250_i128;
    let token_address = setup_token(&env);
    mint(&env, &token_address, &seller, amount);

    client.create(&seller, &invoice_key, &token_address, &amount, &2_000, &0);
    client.fund(&seller, &invoice_key, &amount);

    let token = TokenClient::new(&env, &token_address);
    assert_eq!(token.balance(&seller), 0);
    assert_eq!(token.balance(&client.address), amount);

    env.ledger().set_timestamp(1_000 + DISPUTE_WINDOW_SECS + 1);
    client.release(&invoice_key);

    let record = client.invoice(&invoice_key).unwrap();
    assert_eq!(record.state, EscrowState::Released);
    assert_eq!(token.balance(&seller), amount);
    assert_eq!(token.balance(&client.address), 0);
}

#[test]
fn release_twice_does_not_pay_twice() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = deploy(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 23);
    let amount = 100_i128;
    let token_address = setup_token(&env);
    mint(&env, &token_address, &payer, amount);

    client.create(&seller, &invoice_key, &token_address, &amount, &2_000, &0);
    client.fund(&payer, &invoice_key, &amount);
    env.ledger().set_timestamp(1_000 + DISPUTE_WINDOW_SECS + 1);
    client.release(&invoice_key);
    assert_eq!(
        client.try_release(&invoice_key).unwrap_err().unwrap(),
        EscrowError::InvalidState
    );

    let token = TokenClient::new(&env, &token_address);
    assert_eq!(token.balance(&seller), amount);
    assert_eq!(token.balance(&client.address), 0);
}

#[test]
fn contributors_are_capped_and_refunded_within_resource_limits() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = deploy(&env);
    let seller = Address::generate(&env);
    let invoice_key = key(&env, 24);
    let token_address = setup_token(&env);
    // Leave room so the escrow stays open after all contributor slots fill.
    let amount = i128::from(MAX_CONTRIBUTORS + 1);

    client.create(&seller, &invoice_key, &token_address, &amount, &2_000, &0);

    let mut payers = soroban_sdk::Vec::new(&env);
    for _ in 0..MAX_CONTRIBUTORS {
        let payer = Address::generate(&env);
        mint(&env, &token_address, &payer, 1);
        client.fund(&payer, &invoice_key, &1);
        payers.push_back(payer);
    }

    let extra = Address::generate(&env);
    mint(&env, &token_address, &extra, 1);
    assert_eq!(
        client
            .try_fund(&extra, &invoice_key, &1)
            .unwrap_err()
            .unwrap(),
        EscrowError::TooManyContributors
    );
    assert_eq!(
        client.invoice(&invoice_key).unwrap().contributors.len(),
        MAX_CONTRIBUTORS
    );

    client.refund(&invoice_key);
    let token = TokenClient::new(&env, &token_address);
    let mut direct_refunds = 0_u32;
    for (index, payer) in payers.iter().enumerate() {
        if index < invoice_escrow::MAX_DIRECT_REFUNDS as usize {
            assert_eq!(token.balance(&payer), 1);
            direct_refunds += 1;
        } else {
            // Contributions beyond the direct batch are claimable one by one.
            assert_eq!(token.balance(&payer), 0);
            assert!(client.contribution(&invoice_key, &payer) > 0);
            client.claim_refund(&payer, &invoice_key);
            assert_eq!(token.balance(&payer), 1);
            assert_eq!(client.contribution(&invoice_key, &payer), 0);
        }
    }
    assert_eq!(direct_refunds, invoice_escrow::MAX_DIRECT_REFUNDS);
    assert_eq!(token.balance(&client.address), 0);
    assert_eq!(
        client.invoice(&invoice_key).unwrap().state,
        EscrowState::Refunded
    );
}

#[test]
fn every_state_change_publishes_an_event() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = deploy(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let token_address = setup_token(&env);
    mint(&env, &token_address, &payer, 300);

    // `all()` returns the events of the last invocation, so assert each
    // state change published exactly one typed event.
    let release_key = key(&env, 30);
    client.create(&seller, &release_key, &token_address, &100, &2_000, &0);
    assert_eq!(event_count(&env), 1);
    // Funded actions also emit the token transfer event.
    client.fund(&payer, &release_key, &40);
    assert_eq!(event_count(&env), 2);
    client.fund(&payer, &release_key, &60);
    // Full funding also registers the invoice with the dispute contract.
    assert_eq!(event_count(&env), 3);
    env.ledger().set_timestamp(1_000 + DISPUTE_WINDOW_SECS + 1);
    client.release(&release_key);
    assert_eq!(event_count(&env), 2);

    let refund_key = key(&env, 31);
    client.create(&seller, &refund_key, &token_address, &100, &10_000_000, &0);
    client.fund(&payer, &refund_key, &40);
    client.refund(&refund_key);
    assert_eq!(event_count(&env), 2);

    let cancel_key = key(&env, 32);
    client.create(&seller, &cancel_key, &token_address, &100, &10_000_000, &0);
    client.cancel(&cancel_key);
    assert_eq!(event_count(&env), 1);

    let reclaim_key = key(&env, 33);
    client.create(&seller, &reclaim_key, &token_address, &100, &10_000_000, &0);
    client.fund(&payer, &reclaim_key, &10);
    env.ledger().set_timestamp(10_000_000);
    client.reclaim(&payer, &reclaim_key);
    assert_eq!(event_count(&env), 2);
}

#[test]
fn public_ttl_extension_extends_invoice_and_contribution_entries() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = deploy(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 40);
    let token_address = setup_token(&env);
    mint(&env, &token_address, &payer, 100);

    client.create(&seller, &invoice_key, &token_address, &100, &10_000, &0);
    client.fund(&payer, &invoice_key, &40);

    let invoice_entry = DataKey::Invoice(invoice_key.clone());
    let contribution_entry = DataKey::Contribution(invoice_key.clone(), payer.clone());
    let initial_ttl = env.as_contract(&client.address, || {
        env.storage().persistent().get_ttl(&invoice_entry)
    });
    // Age both persistent entries until they are close to expiry.
    env.ledger()
        .with_mut(|ledger| ledger.sequence_number += initial_ttl - 100);
    let invoice_ttl_before = env.as_contract(&client.address, || {
        env.storage().persistent().get_ttl(&invoice_entry)
    });
    let contribution_ttl_before = env.as_contract(&client.address, || {
        env.storage().persistent().get_ttl(&contribution_entry)
    });

    client.extend_ttl(&invoice_key);

    let invoice_ttl_after = env.as_contract(&client.address, || {
        env.storage().persistent().get_ttl(&invoice_entry)
    });
    let contribution_ttl_after = env.as_contract(&client.address, || {
        env.storage().persistent().get_ttl(&contribution_entry)
    });
    assert!(invoice_ttl_after > invoice_ttl_before);
    assert!(contribution_ttl_after > contribution_ttl_before);
    assert!(client.try_extend_ttl(&key(&env, 99)).is_err());
}

#[test]
fn negative_amounts_and_past_expiries_are_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = deploy(&env);
    let seller = Address::generate(&env);
    let token_address = setup_token(&env);

    assert_eq!(
        client
            .try_create(&seller, &key(&env, 50), &token_address, &-1, &2_000, &0)
            .unwrap_err()
            .unwrap(),
        EscrowError::InvalidAmount
    );
    assert_eq!(
        client
            .try_create(&seller, &key(&env, 51), &token_address, &100, &1_000, &0)
            .unwrap_err()
            .unwrap(),
        EscrowError::InvalidExpiry
    );
    assert_eq!(
        client
            .try_create(&seller, &key(&env, 52), &token_address, &100, &999, &0)
            .unwrap_err()
            .unwrap(),
        EscrowError::InvalidExpiry
    );
}
