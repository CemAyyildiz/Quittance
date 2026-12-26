//! Admin-settable seller KYC flags.
//!
//! Standalone Soroban contract. It adopts the shared `admin_control` rlib for
//! admin storage, two-step transfer, cancellation, and renunciation.

#![no_std]

mod storage;
mod types;

use admin_control::AdminError;
use soroban_sdk::{contract, contractimpl, panic_with_error, Address, Env};

#[cfg(test)]
mod tests;

/// Stores whether each seller has passed KYC.
#[contract]
pub struct SellerKycFlag;

#[contractimpl]
impl SellerKycFlag {
    /// Install the initial administrator through the shared admin control.
    pub fn __constructor(env: Env, admin: Address) {
        let _ = admin_control::init(&env, &admin);
    }

    /// Set or clear the KYC flag for `seller`. Requires the current admin.
    pub fn set_verified(env: Env, seller: Address, verified: bool) {
        if let Err(error) = admin_control::require_admin(&env) {
            panic_with_error!(&env, error);
        }
        storage::set_verified(&env, &seller, verified);
    }

    /// Return the stored KYC flag for `seller`.
    pub fn is_verified(env: Env, seller: Address) -> bool {
        storage::is_verified(&env, &seller)
    }

    /// Current admin, or a dedicated error after renunciation.
    pub fn admin(env: Env) -> Result<Address, AdminError> {
        admin_control::admin(&env)
    }

    /// Pending admin proposal, if any.
    pub fn pending_admin(env: Env) -> Option<Address> {
        admin_control::pending_admin(&env)
    }

    /// Propose `new_admin`; the current admin must authorize.
    pub fn propose_admin(env: Env, new_admin: Address) -> Result<(), AdminError> {
        admin_control::propose(&env, &new_admin)
    }

    /// Accept the pending admin proposal; the pending admin must authorize.
    pub fn accept_admin(env: Env) -> Result<(), AdminError> {
        admin_control::accept(&env)
    }

    /// Cancel a pending proposal; the current admin must authorize.
    pub fn cancel_admin_proposal(env: Env) -> Result<(), AdminError> {
        admin_control::cancel_proposal(&env)
    }

    /// Permanently renounce admin with explicit confirmation.
    pub fn renounce_admin(env: Env, confirm: bool) -> Result<(), AdminError> {
        admin_control::renounce(&env, confirm)
    }
}
