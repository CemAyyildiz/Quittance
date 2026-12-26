//! `fee-tier-lookup` — standalone Soroban contract: tiered fee lookup adopting
//! the shared `admin_control` rlib (issue #1256).

#![no_std]
#![deny(unsafe_code)]

mod storage;
mod tiers;
mod types;

pub use crate::storage::{TTL_LEDGERS, TTL_THRESHOLD};
pub use crate::tiers::{resolve_fee, validate_tier, validate_tiers};
pub use crate::types::{Tier, TierError, MAX_BPS};

use admin_control::AdminError;
use soroban_sdk::{contract, contractimpl, Address, Env, Vec};

/// Tiered fee lookup contract.
#[contract]
pub struct FeeTierLookup;

#[contractimpl]
impl FeeTierLookup {
    /// Store the fee `admin` at deploy time through `admin_control`.
    pub fn __constructor(env: Env, admin: Address) {
        let _ = admin_control::init(&env, &admin);
        storage::set_tiers(&env, &Vec::new(&env));
    }

    /// Return the current fee admin, or a dedicated error after renunciation.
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

    /// Append a single bracket to the tier list. Admin-only.
    pub fn set_tier(env: Env, upto_amount: i128, bps: u32) -> Result<(), TierError> {
        require_admin(&env)?;

        let candidate = Tier { upto_amount, bps };
        validate_tier(&candidate)?;

        let mut current = storage::tiers(&env);
        if let Some(last) = current.last() {
            if upto_amount <= last.upto_amount {
                return Err(TierError::InvalidBound);
            }
        }
        current.push_back(candidate);
        storage::set_tiers(&env, &current);
        Ok(())
    }

    /// Replace the whole tier list. Admin-only.
    pub fn set_tiers(env: Env, tiers: Vec<Tier>) -> Result<(), TierError> {
        require_admin(&env)?;
        validate_tiers(&tiers)?;
        storage::set_tiers(&env, &tiers);
        Ok(())
    }

    /// Resolve the fee (basis points) that applies to `amount`.
    pub fn fee_bps_for(env: Env, amount: i128) -> Result<u32, TierError> {
        let tiers = storage::tiers(&env);
        resolve_fee(&tiers, amount)
    }

    /// Return a copy of the configured brackets, in ascending bound order.
    pub fn tiers(env: Env) -> Vec<Tier> {
        storage::tiers(&env)
    }
}

fn require_admin(env: &Env) -> Result<Address, TierError> {
    admin_control::require_admin(env).map_err(|error| match error {
        AdminError::AdminRenounced => TierError::AdminRenounced,
        _ => TierError::NotAuthorised,
    })
}
