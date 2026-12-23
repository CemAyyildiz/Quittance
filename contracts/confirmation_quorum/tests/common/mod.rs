#![allow(dead_code)]

use confirmation_quorum::{
    ActionDescriptor, ActionKind, ConfirmationQuorum, ConfirmationQuorumClient,
};
use soroban_sdk::{testutils::Address as _, vec, Address, BytesN, Env};

pub fn deploy(env: &Env) -> ConfirmationQuorumClient<'_> {
    let contract_id = env.register(ConfirmationQuorum, ());
    ConfirmationQuorumClient::new(env, &contract_id)
}

pub fn key(env: &Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, &[seed; 32])
}

/// Fixed escrow contract address used by the descriptors in these tests.
pub const ESCROW_STRKEY: &str = "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR";

pub fn escrow(env: &Env) -> Address {
    Address::from_str(env, ESCROW_STRKEY)
}

pub fn action(env: &Env, seed: u8, kind: ActionKind, amount: i128) -> ActionDescriptor {
    ActionDescriptor {
        escrow: escrow(env),
        invoice_key: key(env, seed),
        action: kind,
        amount,
    }
}

pub fn setup_two_of_three(
    env: &Env,
) -> (
    ConfirmationQuorumClient<'_>,
    Address,
    Address,
    Address,
    Address,
) {
    let client = deploy(env);
    let admin = Address::generate(env);
    let first = Address::generate(env);
    let second = Address::generate(env);
    let third = Address::generate(env);
    client.initialize(
        &admin,
        &vec![env, first.clone(), second.clone(), third.clone()],
        &2,
    );
    (client, admin, first, second, third)
}
