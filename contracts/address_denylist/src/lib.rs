//! Address denylist adopting the shared `admin_control` rlib (issue #1256).

#![no_std]

mod list;
mod types;

pub use types::{DenyError, Role};

use admin_control::AdminError;
use soroban_sdk::{contract, contractimpl, Address, Env};

#[cfg(test)]
mod tests;

/// Admin-managed list of addresses blocked as issuer and as payer.
#[contract]
pub struct AddressDenylist;

#[contractimpl]
impl AddressDenylist {
    /// Install the initial administrator through the shared admin control.
    pub fn __constructor(env: Env, admin: Address) {
        let _ = admin_control::init(&env, &admin);
    }

    /// Adds `who` to the denylist. The stored admin is authorized internally.
    pub fn deny(env: Env, who: Address) {
        list::deny(&env, &who);
    }

    /// Removes `who` from the denylist. Missing entries are left unchanged.
    pub fn allow(env: Env, who: Address) {
        list::allow(&env, &who);
    }

    /// Returns true when `who` is currently denied.
    pub fn is_denied(env: Env, who: Address) -> bool {
        list::is_denied(&env, &who)
    }

    /// Returns false when `who` is denied, for both issuer and payer roles.
    pub fn role_allowed(env: Env, who: Address, role: Role) -> bool {
        match role {
            Role::Issuer | Role::Payer => !list::is_denied(&env, &who),
        }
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
