mod common;

use common::{deploy, key};

use invoice_escrow::EscrowState;

use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, Env,
};

fn token_setup(env: &Env, payer: &Address, amount: i128) -> Address {
    let admin = Address::generate(env);

    let token_address = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();

    let sac = StellarAssetClient::new(env, &token_address);

    sac.mint(payer, &amount);

    token_address
}

#[test]

fn create_fund_release_lifecycle() {
    let env = Env::default();

    env.mock_all_auths();

    env.ledger().set_timestamp(1_000);

    let client = deploy(&env);

    let seller = Address::generate(&env);

    let payer = Address::generate(&env);

    let invoice_key = key(&env, 1);

    let amount = 1_000_i128;

    let token_address = token_setup(&env, &payer, amount);

    client.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000,
        &0,
        &None,
    );

    let record = client.invoice(&invoice_key).unwrap();

    assert_eq!(record.state, EscrowState::Open);

    assert_eq!(record.release_after, 1_000);

    client.fund(&payer, &invoice_key, &400);

    client.fund(&payer, &invoice_key, &600);

    let record = client.invoice(&invoice_key).unwrap();

    assert_eq!(record.state, EscrowState::Funded);

    assert_eq!(record.funded, amount);

    assert_eq!(client.contribution(&invoice_key, &payer), amount);

    let token = TokenClient::new(&env, &token_address);

    assert_eq!(token.balance(&client.address), amount);

    client.release(&invoice_key);

    let record = client.invoice(&invoice_key).unwrap();

    assert_eq!(record.state, EscrowState::Released);

    assert_eq!(token.balance(&seller), amount);

    assert_eq!(token.balance(&client.address), 0);

    assert!(client.try_release(&invoice_key).is_err());
}

#[test]

fn cancel_only_when_unfunded() {
    let env = Env::default();

    env.mock_all_auths();

    env.ledger().set_timestamp(1_000);

    let client = deploy(&env);

    let seller = Address::generate(&env);

    let payer = Address::generate(&env);

    let invoice_key = key(&env, 2);

    let amount = 500_i128;

    let token_address = token_setup(&env, &payer, amount);

    client.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000,
        &0,
        &None,
    );

    client.cancel(&invoice_key);

    assert_eq!(
        client.invoice(&invoice_key).unwrap().state,
        EscrowState::Cancelled
    );

    // A funded escrow cannot be cancelled.

    let invoice_key2 = key(&env, 3);

    client.create(
        &seller,
        &invoice_key2,
        &token_address,
        &amount,
        &10_000,
        &0,
        &None,
    );

    client.fund(&payer, &invoice_key2, &amount);

    assert!(client.try_cancel(&invoice_key2).is_err());
}

#[test]

fn reclaim_after_expiry() {
    let env = Env::default();

    env.mock_all_auths();

    env.ledger().set_timestamp(100);

    let client = deploy(&env);

    let seller = Address::generate(&env);

    let payer = Address::generate(&env);

    let invoice_key = key(&env, 4);

    let amount = 300_i128;

    let token_address = token_setup(&env, &payer, amount);

    client.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &200,
        &0,
        &None,
    );

    client.fund(&payer, &invoice_key, &120);

    // Before expiry reclaim is rejected.

    assert!(client.try_reclaim(&payer, &invoice_key).is_err());

    env.ledger().set_timestamp(200);

    client.reclaim(&payer, &invoice_key);

    let token = TokenClient::new(&env, &token_address);

    assert_eq!(token.balance(&payer), amount);

    assert_eq!(client.contribution(&invoice_key, &payer), 0);

    assert_eq!(client.invoice(&invoice_key).unwrap().funded, 0);
}

#[test]

fn refund_returns_funds_to_contributors() {
    let env = Env::default();

    env.mock_all_auths();

    env.ledger().set_timestamp(1_000);

    let client = deploy(&env);

    let seller = Address::generate(&env);

    let payer_a = Address::generate(&env);

    let payer_b = Address::generate(&env);

    let invoice_key = key(&env, 5);

    let amount = 900_i128;

    let token_address = token_setup(&env, &payer_a, 500);

    let sac = StellarAssetClient::new(&env, &token_address);

    sac.mint(&payer_b, &400);

    client.create(
        &seller,
        &invoice_key,
        &token_address,
        &amount,
        &10_000,
        &0,
        &None,
    );

    client.fund(&payer_a, &invoice_key, &500);

    client.fund(&payer_b, &invoice_key, &400);

    client.refund(&invoice_key);

    let record = client.invoice(&invoice_key).unwrap();

    assert_eq!(record.state, EscrowState::Refunded);

    assert_eq!(record.funded, 0);

    let token = TokenClient::new(&env, &token_address);

    assert_eq!(token.balance(&payer_a), 500);

    assert_eq!(token.balance(&payer_b), 400);

    assert_eq!(token.balance(&seller), 0);
}
