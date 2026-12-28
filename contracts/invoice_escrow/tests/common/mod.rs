#![allow(dead_code)]

use dispute_flag::{DisputeFlag, DisputeFlagClient};
use invoice_escrow::{InvoiceEscrow, InvoiceEscrowClient};
use soroban_sdk::{testutils::Address as _, Address, BytesN, Env};

pub struct Harness<'a> {
    pub escrow: InvoiceEscrowClient<'a>,
    pub escrow_id: Address,
    pub dispute: DisputeFlagClient<'a>,
    pub dispute_id: Address,
    pub resolver: Address,
}

pub fn deploy_all(env: &Env) -> Harness<'_> {
    let resolver = Address::generate(env);
    let dispute_id = env.register(DisputeFlag, (resolver.clone(),));
    let escrow_id = env.register(InvoiceEscrow, (dispute_id.clone(),));
    let escrow = InvoiceEscrowClient::new(env, &escrow_id);
    let dispute = DisputeFlagClient::new(env, &dispute_id);
    env.mock_all_auths();
    dispute.set_escrow(&escrow_id);
    Harness {
        escrow,
        escrow_id,
        dispute,
        dispute_id,
        resolver,
    }
}

pub fn deploy(env: &Env) -> InvoiceEscrowClient<'_> {
    deploy_all(env).escrow
}

pub fn key(env: &Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, &[seed; 32])
}
