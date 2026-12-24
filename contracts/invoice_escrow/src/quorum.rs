//! Client interface for the optional confirmation quorum contract.
//!
//! The types mirror `confirmation_quorum::ActionDescriptor` field for field, so
//! the escrow can call a deployed quorum contract without linking its code.

use soroban_sdk::{contractclient, contracttype, Address, BytesN, Env};

/// Kind of escrow action a quorum confirms.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ActionKind {
    /// Release the escrowed funds to the seller.
    Release,
    /// Refund the escrowed funds to the contributors.
    Refund,
}

/// Descriptor of the action a confirmation is bound to.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActionDescriptor {
    /// Escrow contract that will execute the action.
    pub escrow: Address,
    /// Fixed-width 32-byte key of the invoice.
    pub invoice_key: BytesN<32>,
    /// The action kind (Release or Refund).
    pub action: ActionKind,
    /// The amount the action applies to.
    pub amount: i128,
}

/// The part of the confirmation quorum interface the escrow uses.
#[allow(dead_code)]
#[contractclient(name = "QuorumClient")]
pub trait QuorumInterface {
    /// Return whether the stored threshold of observers confirmed `action`.
    fn is_confirmed(env: Env, action: ActionDescriptor) -> bool;
}
