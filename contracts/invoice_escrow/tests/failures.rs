mod common;

use common::{deploy, key};
use invoice_escrow::{EscrowError, DISPUTE_WINDOW_SECS};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, Env,
};

#[test]
fn create_rejects_duplicates_and_invalid_arguments() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = deploy(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 1);
    let token_address = {
        let admin = Address::generate(&env);
        env.register_stellar_asset_contract_v2(admin).address()
    };

    let _ = client.try_create(&seller, &invoice_key, &token_address, &100, &2_000, &0);

    assert_eq!(
        client
            .try_create(&seller, &invoice_key, &token_address, &100, &2_000, &0)
            .unwrap_err()
            .unwrap(),
        EscrowError::AlreadyExists
    );
    assert_eq!(
        client
            .try_create(&seller, &key(&env, 2), &token_address, &0, &2_000, &0)
            .unwrap_err()
            .unwrap(),
        EscrowError::InvalidAmount
    );
    assert_eq!(
        client
            .try_create(&seller, &key(&env, 3), &token_address, &100, &500, &0)
            .unwrap_err()
            .unwrap(),
        EscrowError::InvalidExpiry
    );
    let _ = payer;
}

#[test]
fn fund_rejects_invalid_state_and_overfunding() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = deploy(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 4);
    let amount = 100_i128;
    let token_address = {
        let admin = Address::generate(&env);
        let address = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        StellarAssetClient::new(&env, &address).mint(&payer, &amount);
        address
    };

    let _ = client.try_create(&seller, &invoice_key, &token_address, &amount, &2_000, &0);

    assert_eq!(
        client
            .try_fund(&payer, &invoice_key, &0)
            .unwrap_err()
            .unwrap(),
        EscrowError::InvalidAmount
    );
    assert_eq!(
        client
            .try_fund(&payer, &invoice_key, &(amount + 1))
            .unwrap_err()
            .unwrap(),
        EscrowError::Overfunded
    );

    // Expired escrow cannot be funded.
    let expired_key = key(&env, 5);
    let _ = client.try_create(&seller, &expired_key, &token_address, &amount, &1_001, &0);
    env.ledger().set_timestamp(1_001);
    assert_eq!(
        client
            .try_fund(&payer, &expired_key, &10)
            .unwrap_err()
            .unwrap(),
        EscrowError::Expired
    );
}

#[test]
fn release_requires_funding_and_hold_period() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = deploy(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 6);
    let amount = 100_i128;
    let token_address = {
        let admin = Address::generate(&env);
        let address = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        StellarAssetClient::new(&env, &address).mint(&payer, &amount);
        address
    };

    let _ = client.try_create(&seller, &invoice_key, &token_address, &amount, &2_000, &10);
    let _ = client.try_fund(&payer, &invoice_key, &amount);

    // Hold period has not elapsed yet.
    assert_eq!(
        client.try_release(&invoice_key).unwrap_err().unwrap(),
        EscrowError::HoldNotElapsed
    );

    env.ledger().set_timestamp(1_010);
    assert_eq!(
        client.try_release(&invoice_key).unwrap_err().unwrap(),
        EscrowError::DisputeNotFinalizable
    );
    env.ledger().set_timestamp(1_000 + DISPUTE_WINDOW_SECS + 1);
    let _ = client.try_release(&invoice_key);
    assert_eq!(
        client.try_release(&invoice_key).unwrap_err().unwrap(),
        EscrowError::InvalidState
    );
}

#[test]
fn unauthorized_and_missing_escrow_calls_fail() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = deploy(&env);
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    let invoice_key = key(&env, 7);
    let amount = 100_i128;
    let token_address = {
        let admin = Address::generate(&env);
        env.register_stellar_asset_contract_v2(admin).address()
    };

    let _ = client.try_create(&seller, &invoice_key, &token_address, &amount, &2_000, &0);

    // Fund a separate escrow completely so release can reach the auth check.
    let funded_key = key(&env, 8);
    let minted = StellarAssetClient::new(&env, &token_address);
    minted.mint(&payer, &amount);
    let _ = client.try_create(&seller, &funded_key, &token_address, &amount, &2_000, &0);
    let _ = client.try_fund(&payer, &funded_key, &amount);

    env.set_auths(&[]);
    assert!(client
        .try_create(&seller, &key(&env, 9), &token_address, &amount, &2_000, &0)
        .is_err());
    assert!(client.try_fund(&payer, &invoice_key, &10).is_err());
    assert!(client.try_release(&funded_key).is_err());
    assert!(client.try_cancel(&invoice_key).is_err());
    assert!(client.try_refund(&invoice_key).is_err());
    assert!(client.try_claim_refund(&payer, &funded_key).is_err());
    assert!(client.try_reclaim(&payer, &invoice_key).is_err());
    assert!(client
        .try_set_quorum(&invoice_key, &Some(Address::generate(&env)))
        .is_err());
    assert!(client.try_extend_ttl(&key(&env, 99)).is_err());
    assert!(client.invoice(&key(&env, 99)).is_none());
    let _ = TokenClient::new(&env, &token_address);
}
