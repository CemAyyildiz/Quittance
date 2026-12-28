#![allow(dead_code)]

use dispute_flag::{DisputeFlag, DisputeFlagClient, DisputeOutcome};
use invoice_key::{InvoiceKey, TESTNET_PASSPHRASE};
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, Ledger as _},
    Address, BytesN, Env,
};

#[contracttype]
enum MockKey {
    Contribution(BytesN<32>, Address),
    Settled(BytesN<32>),
}

/// Minimal escrow stand-in that answers the dispute contract's cross-contract
/// `contribution` read and records the `settle_dispute` outcome.
#[contract]
pub struct MockEscrow;

#[contractimpl]
impl MockEscrow {
    pub fn contribution(env: Env, invoice_key: BytesN<32>, payer: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&MockKey::Contribution(invoice_key, payer))
            .unwrap_or(0)
    }

    pub fn settle_dispute(env: Env, invoice_key: BytesN<32>, outcome: DisputeOutcome) {
        env.storage()
            .persistent()
            .set(&MockKey::Settled(invoice_key), &outcome);
    }

    pub fn settled_outcome(env: Env, invoice_key: BytesN<32>) -> Option<DisputeOutcome> {
        env.storage()
            .persistent()
            .get(&MockKey::Settled(invoice_key))
    }
}

pub fn set_contribution(
    env: &Env,
    escrow: &Address,
    invoice_key: &BytesN<32>,
    payer: &Address,
    amount: i128,
) {
    env.as_contract(escrow, || {
        env.storage().persistent().set(
            &MockKey::Contribution(invoice_key.clone(), payer.clone()),
            &amount,
        );
    });
}

pub fn settled_outcome(
    env: &Env,
    escrow: &Address,
    invoice_key: &BytesN<32>,
) -> Option<DisputeOutcome> {
    env.as_contract(escrow, || {
        env.storage()
            .persistent()
            .get(&MockKey::Settled(invoice_key.clone()))
    })
}

#[allow(dead_code)]
pub fn invoice_key(env: &Env, id: &str) -> BytesN<32> {
    let key = InvoiceKey::derive(TESTNET_PASSPHRASE, id);
    BytesN::from_array(env, key.as_bytes())
}

pub struct Harness {
    pub env: Env,
    pub contract_id: Address,
    pub escrow: Address,
    pub resolver: Address,
    pub payer: Address,
    pub invoice_key: BytesN<32>,
}

impl Harness {
    pub fn client(&self) -> DisputeFlagClient<'_> {
        DisputeFlagClient::new(&self.env, &self.contract_id)
    }
}

#[allow(dead_code)]
pub fn setup() -> Harness {
    let env = Env::default();
    env.ledger().set_timestamp(1_000);
    let resolver = Address::generate(&env);
    let payer = Address::generate(&env);
    let contract_id = env.register(DisputeFlag, (resolver.clone(),));
    let escrow = env.register(MockEscrow, ());
    let invoice_key = invoice_key(&env, "invoice_1");
    set_contribution(&env, &escrow, &invoice_key, &payer, 100);
    env.mock_all_auths();
    DisputeFlagClient::new(&env, &contract_id).set_escrow(&escrow);
    env.set_auths(&[]);
    Harness {
        env,
        contract_id,
        escrow,
        resolver,
        payer,
        invoice_key,
    }
}

#[allow(dead_code)]
pub fn register(h: &Harness, invoice_key: &BytesN<32>, paid_at: u64, window_secs: u64) {
    h.env.mock_all_auths();
    h.client()
        .register_invoice(&h.escrow, invoice_key, &paid_at, &window_secs);
}

#[allow(dead_code)]
pub fn record(h: &Harness, paid_at: u64, window_secs: u64) {
    register(h, &h.invoice_key, paid_at, window_secs);
}

#[allow(dead_code)]
pub fn evidence(env: &Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, &[seed; 32])
}
