//! Client interface for the escrow contract cross-contract contributor read.
//!
//! The type mirrors `invoice_escrow`'s `contribution` entry point without
//! linking the escrow crate.

use soroban_sdk::{contractclient, Address, BytesN, Env};

use crate::types::DisputeOutcome;

/// The part of the escrow interface the dispute contract uses.
#[allow(dead_code)]
#[contractclient(name = "EscrowClient")]
pub trait EscrowInterface {
    /// Return the amount contributed by `payer` for `invoice_key`.
    fn contribution(env: Env, invoice_key: BytesN<32>, payer: Address) -> i128;

    /// Execute a resolved dispute outcome. Only the dispute contract is
    /// accepted by the escrow.
    fn settle_dispute(env: Env, invoice_key: BytesN<32>, outcome: DisputeOutcome);
}
