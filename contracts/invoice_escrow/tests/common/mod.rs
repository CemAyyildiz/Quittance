#![allow(dead_code)]

use invoice_escrow::{InvoiceEscrow, InvoiceEscrowClient};
use soroban_sdk::{BytesN, Env};

pub fn deploy(env: &Env) -> InvoiceEscrowClient<'_> {
    let contract_id = env.register(InvoiceEscrow, ());
    InvoiceEscrowClient::new(env, &contract_id)
}

pub fn key(env: &Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, &[seed; 32])
}
