#![no_std]

//! Admin-controlled seller suspension flag adopting the shared `admin_control`
//! rlib (issue #1256).

mod admin;
mod storage;
mod types;

pub use types::DataKey;

use admin_control::AdminError;
use soroban_sdk::{contract, contractimpl, Address, Env};

#[contract]
pub struct SellerSuspensionFlag;

#[contractimpl]
impl SellerSuspensionFlag {
    /// Create an instance controlled by `admin`.
    pub fn __constructor(env: Env, admin: Address) {
        let _ = admin_control::init(&env, &admin);
    }

    /// Suspend `seller`. The current administrator must authorize.
    pub fn suspend(env: Env, seller: Address) {
        admin::require_or_panic(&env);
        storage::set_suspended(&env, &seller, true);
    }

    /// Reinstate `seller`. The current administrator must authorize.
    pub fn reinstate(env: Env, seller: Address) {
        admin::require_or_panic(&env);
        storage::set_suspended(&env, &seller, false);
    }

    /// Return whether `seller` is currently suspended.
    pub fn is_suspended(env: Env, seller: Address) -> bool {
        storage::is_suspended(&env, &seller)
    }

    /// Invoice-style convenience predicate; inverse of `is_suspended`.
    pub fn is_allowed(env: Env, seller: Address) -> bool {
        !storage::is_suspended(&env, &seller)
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
