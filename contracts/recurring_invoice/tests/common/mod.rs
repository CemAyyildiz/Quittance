//! Shared test setup for the recurring invoice contract.

use recurring_invoice::{RecurringInvoice, RecurringInvoiceClient};
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::{Address, Env};

pub const AMOUNT: i128 = 1_000;
pub const INTERVAL: u64 = 86_400;
pub const START: u64 = 1_700_000_000;

pub struct Setup {
    pub env: Env,
    pub client: RecurringInvoiceClient<'static>,
    pub contract_id: Address,
    pub token_id: Address,
    pub seller: Address,
    pub payer: Address,
}

pub fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(START);
    let contract_id = env.register(RecurringInvoice, ());
    let client = RecurringInvoiceClient::new(&env, &contract_id);
    let token_admin = Address::generate(&env);
    let token_contract = env.register_stellar_asset_contract_v2(token_admin.clone());
    let token_id = token_contract.address();
    let seller = Address::generate(&env);
    let payer = Address::generate(&env);
    Setup {
        env,
        client,
        contract_id,
        token_id,
        seller,
        payer,
    }
}

pub fn mint(setup: &Setup, to: &Address, amount: i128) {
    let asset = StellarAssetClient::new(&setup.env, &setup.token_id);
    asset.mint(to, &amount);
}

pub fn approve(setup: &Setup, amount: i128, expiration_ledger: u32) {
    let token = TokenClient::new(&setup.env, &setup.token_id);
    token.approve(
        &setup.payer,
        &setup.contract_id,
        &amount,
        &expiration_ledger,
    );
}

pub fn propose(setup: &Setup, max_charges: u32, catch_up_limit: u32) -> u64 {
    setup.client.propose(
        &setup.seller,
        &setup.payer,
        &setup.token_id,
        &AMOUNT,
        &INTERVAL,
        &START,
        &max_charges,
        &catch_up_limit,
    )
}

pub fn propose_and_accept(setup: &Setup, max_charges: u32, catch_up_limit: u32) -> u64 {
    let id = propose(setup, max_charges, catch_up_limit);
    mint(setup, &setup.payer, AMOUNT * i128::from(max_charges));
    approve(setup, AMOUNT * i128::from(max_charges), 10_000);
    setup.client.accept(&setup.payer, &id);
    id
}
