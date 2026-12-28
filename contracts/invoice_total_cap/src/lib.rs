#![no_std]

//! `invoice-total-cap` — per-seller invoice total cap adopting the shared
//! `admin_control` rlib (issue #1256).

use admin_control::AdminError;
use quittance_storage_ttl::{bump_instance, bump_persistent};
use soroban_sdk::{contract, contractimpl, Address, Env};

mod cap;
mod types;

pub use crate::cap::{checked_total, is_valid_amount, remaining_capacity, would_exceed_cap};
pub use crate::types::{
    CapError, CapUpdatedEvent, DataKey, InitializedEvent, InvoiceRecordedEvent,
};

// Production retention: 17,280 ledgers = 1 day at 5-second ledger close.
// Renew when 30 days remain (518,400 ledgers) and extend to 90 days
// (1,555,200 ledgers), inside the network's 6,312,000-ledger max_entry_ttl.
const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_LEDGERS: u32 = 90 * 17_280;

fn map_admin_error(error: AdminError) -> CapError {
    match error {
        AdminError::NotInitialized => CapError::NotInitialized,
        AdminError::AdminRenounced => CapError::AdminRenounced,
        _ => CapError::Unauthorized,
    }
}

fn load_admin(env: &Env) -> Result<Address, CapError> {
    admin_control::admin(env).map_err(map_admin_error)
}

fn require_admin(env: &Env) -> Result<Address, CapError> {
    admin_control::require_admin(env).map_err(map_admin_error)
}

fn load_cap(env: &Env) -> Result<i128, CapError> {
    env.storage()
        .instance()
        .get(&DataKey::Cap)
        .ok_or(CapError::NotInitialized)
}

fn load_total(env: &Env, seller: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::SellerTotal(seller.clone()))
        .unwrap_or(0)
}

fn store_total(env: &Env, seller: &Address, total: i128) {
    let key = DataKey::SellerTotal(seller.clone());
    env.storage().persistent().set(&key, &total);
    bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
}

/// Per-seller invoice total cap.
#[contract]
pub struct InvoiceTotalCap;

#[contractimpl]
impl InvoiceTotalCap {
    /// Configure the contract with an admin and an initial cap.
    ///
    /// The admin must authorize. Initialization may happen once.
    pub fn initialize(env: Env, admin: Address, cap: i128) -> Result<(), CapError> {
        if admin_control::admin(&env).is_ok() {
            return Err(CapError::AlreadyInitialized);
        }
        if cap < 0 {
            return Err(CapError::InvalidCap);
        }

        admin.require_auth();
        admin_control::init(&env, &admin).map_err(map_admin_error)?;

        env.storage().instance().set(&DataKey::Cap, &cap);
        bump_instance(&env, TTL_THRESHOLD, TTL_LEDGERS);
        env.events().publish_event(&InitializedEvent {
            admin: admin.clone(),
            cap,
        });

        Ok(())
    }

    /// Change the cap. Only the current admin may call this.
    pub fn set_cap(env: Env, cap: i128) -> Result<(), CapError> {
        let admin = require_admin(&env)?;
        if cap < 0 {
            return Err(CapError::InvalidCap);
        }

        env.storage().instance().set(&DataKey::Cap, &cap);
        bump_instance(&env, TTL_THRESHOLD, TTL_LEDGERS);
        env.events().publish_event(&CapUpdatedEvent {
            admin: admin.clone(),
            cap,
        });

        Ok(())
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

    /// Return the currently configured cap.
    pub fn cap(env: Env) -> Result<i128, CapError> {
        load_cap(&env)
    }

    /// Return a seller's current running total. Unknown sellers have a total
    /// of zero.
    pub fn running_total(env: Env, seller: Address) -> i128 {
        load_total(&env, &seller)
    }

    /// Record an invoice for `seller` and return the updated running total.
    ///
    /// The seller must authorize the call. The amount must be strictly
    /// positive. The call fails with [`CapError::CapExceeded`] when the new
    /// total would be greater than the configured cap, leaving the stored
    /// total unchanged.
    pub fn record_invoice(env: Env, seller: Address, amount: i128) -> Result<i128, CapError> {
        if !is_valid_amount(amount) {
            return Err(CapError::InvalidAmount);
        }

        seller.require_auth();

        let cap = load_cap(&env)?;
        let current = load_total(&env, &seller);
        let new_total = checked_total(current, amount).ok_or(CapError::Overflow)?;

        if new_total > cap {
            return Err(CapError::CapExceeded);
        }

        store_total(&env, &seller, new_total);
        bump_instance(&env, TTL_THRESHOLD, TTL_LEDGERS);
        env.events().publish_event(&InvoiceRecordedEvent {
            seller: seller.clone(),
            amount,
            new_total,
        });

        Ok(new_total)
    }

    /// Pure cap predicate with the same argument shape as the documented
    /// off-chain API.
    #[must_use]
    pub fn would_exceed_cap(
        _seller: Address,
        running_total: i128,
        new_amount: i128,
        cap: i128,
    ) -> bool {
        cap::would_exceed_cap(running_total, new_amount, cap)
    }

    /// State-aware variant of [`InvoiceTotalCap::would_exceed_cap`].
    pub fn would_exceed_cap_for(
        env: Env,
        seller: Address,
        new_amount: i128,
    ) -> Result<bool, CapError> {
        if !is_valid_amount(new_amount) {
            return Err(CapError::InvalidAmount);
        }

        let cap = load_cap(&env)?;
        let current = load_total(&env, &seller);
        Ok(cap::would_exceed_cap(current, new_amount, cap))
    }

    /// Remaining capacity for `seller` under the current cap.
    pub fn remaining_for(env: Env, seller: Address) -> Result<i128, CapError> {
        let _admin = load_admin(&env)?;
        let cap = load_cap(&env)?;
        let current = load_total(&env, &seller);
        Ok(remaining_capacity(current, cap))
    }
}

#[cfg(test)]
mod test;

#[cfg(test)]
mod ttl_tests {
    use super::{TTL_LEDGERS, TTL_THRESHOLD};

    #[test]
    fn ttl_constants_use_production_retention() {
        assert_eq!(TTL_THRESHOLD, 30 * 17_280);
        assert_eq!(TTL_LEDGERS, 90 * 17_280);
        const {
            assert!(TTL_LEDGERS <= 6_312_000);
            assert!(TTL_LEDGERS > TTL_THRESHOLD);
        }
    }
}
