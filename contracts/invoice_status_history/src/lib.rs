#![no_std]

//! Standalone, append-only Soroban log of invoice status changes adopting the
//! shared `admin_control` rlib (issue #1256).

mod storage;
mod types;

pub use types::{Error, Status, Transition};

use admin_control::AdminError;
use soroban_sdk::{contract, contractimpl, panic_with_error, Address, BytesN, Env, Vec};

/// Records an authorized audit trail, separately for each invoice key.
#[contract]
pub struct InvoiceStatusHistory;

#[contractimpl]
impl InvoiceStatusHistory {
    /// Install the initial administrator through the shared admin control.
    pub fn __constructor(env: Env, admin: Address) {
        let _ = admin_control::init(&env, &admin);
    }

    /// Append a status change with the current ledger timestamp.
    ///
    /// The configured writer must authorize the call. The first entry may
    /// start at any status; later entries must continue from the last `to`.
    /// This log does not impose invoice lifecycle rules on the caller.
    pub fn append(
        env: Env,
        invoice_key: BytesN<32>,
        from: Status,
        to: Status,
    ) -> Result<(), Error> {
        match admin_control::require_admin(&env) {
            Ok(_) => {}
            Err(AdminError::AdminRenounced) => return Err(Error::AdminRenounced),
            Err(error) => panic_with_error!(&env, error),
        }

        if from == to {
            return Err(Error::UnchangedStatus);
        }

        let history = storage::load(&env, &invoice_key);
        if !history.is_empty() && history.get(history.len() - 1).unwrap().to != from {
            return Err(Error::DisconnectedTransition);
        }

        let entry = Transition {
            from,
            to,
            at: env.ledger().timestamp(),
        };
        storage::append(&env, &invoice_key, entry, history);
        Ok(())
    }

    /// Return the complete stored history in append order, or an empty vector.
    pub fn history_of(env: Env, invoice_key: BytesN<32>) -> Vec<Transition> {
        storage::load(&env, &invoice_key)
    }

    /// Current administrator, or a dedicated error after renunciation.
    pub fn admin(env: Env) -> Result<Address, AdminError> {
        admin_control::admin(&env)
    }

    /// Pending admin proposal, if any.
    pub fn pending_admin(env: Env) -> Option<Address> {
        admin_control::pending_admin(&env)
    }

    /// Propose a new administrator; the current admin must authorize.
    pub fn propose_admin(env: Env, new_admin: Address) -> Result<(), AdminError> {
        admin_control::propose(&env, &new_admin)
    }

    /// Accept the pending administrator; the pending admin must authorize.
    pub fn accept_admin(env: Env) -> Result<(), AdminError> {
        admin_control::accept(&env)
    }

    /// Cancel a pending proposal; the current admin must authorize.
    pub fn cancel_admin_proposal(env: Env) -> Result<(), AdminError> {
        admin_control::cancel_proposal(&env)
    }

    /// Permanently renounce the admin role with explicit confirmation.
    pub fn renounce_admin(env: Env, confirm: bool) -> Result<(), AdminError> {
        admin_control::renounce(&env, confirm)
    }
}

#[cfg(test)]
mod tests;
