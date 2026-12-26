//! `admin_control` — shared Soroban rlib for admin authorization with a
//! two-step transfer, proposal cancellation, and renunciation (issue #1256).
//!
//! The crate stores the current admin and a pending admin under namespaced
//! instance keys built with `contracts/data_key_prefix`:
//!
//! - `prefixed("v1:admin")`
//! - `prefixed("v1:pending_admin")`
//!
//! Every state transition publishes an event that names the actor. Adopting
//! contracts call [`init`] in their constructor and expose identical admin
//! entry points that delegate to [`propose`], [`accept`], [`cancel_proposal`],
//! and [`renounce`].

#![no_std]
#![deny(unsafe_code)]

extern crate alloc;

use quittance_data_key_prefix::prefixed;
use quittance_storage_ttl::bump_instance;
use soroban_sdk::{contracterror, contractevent, Address, Bytes, Env};

/// Namespace for the current admin address.
pub const ADMIN_KEY_NAMESPACE: &str = "v1:admin";
/// Namespace for a pending admin proposal.
pub const PENDING_ADMIN_KEY_NAMESPACE: &str = "v1:pending_admin";
/// TTL threshold for instance storage bumps. 30 days at 5-second ledgers
/// (17,280 ledgers/day) = 518,400 ledgers.
pub const TTL_THRESHOLD: u32 = 30 * 17_280;
/// Ledgers added when instance storage TTL is bumped: 90 days =
/// 1,555,200 ledgers, inside the network's 6,312,000-ledger `max_entry_ttl`.
pub const TTL_LEDGERS: u32 = 90 * 17_280;

/// Errors returned by admin control operations.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AdminError {
    /// The contract was never initialized with an admin.
    NotInitialized = 1,
    /// `init` was called on an already-initialized contract.
    AlreadyInitialized = 2,
    /// No admin transfer proposal is pending.
    NoPendingAdmin = 3,
    /// The proposed admin is already the current admin.
    SameAdmin = 4,
    /// `renounce` requires explicit `confirm = true`.
    ConfirmationRequired = 5,
    /// The admin renounced; privileged operations are permanently disabled.
    AdminRenounced = 6,
}

/// Build the namespaced instance key for `namespace` as Soroban `Bytes`.
pub fn namespaced_key(env: &Env, namespace: &str) -> Bytes {
    let raw = prefixed(namespace).unwrap_or_default();
    let mut key = Bytes::new(env);
    for byte in raw {
        key.push_back(byte);
    }
    key
}

fn admin_key(env: &Env) -> Bytes {
    namespaced_key(env, ADMIN_KEY_NAMESPACE)
}

fn pending_key(env: &Env) -> Bytes {
    namespaced_key(env, PENDING_ADMIN_KEY_NAMESPACE)
}

fn read_admin_slot(env: &Env) -> Option<Option<Address>> {
    env.storage()
        .instance()
        .get::<_, Option<Address>>(&admin_key(env))
}

fn bump(env: &Env) {
    bump_instance(env, TTL_THRESHOLD, TTL_LEDGERS);
}

/// Emitted when the admin is initialized.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminInitialized {
    /// Address installed as admin.
    #[topic]
    pub actor: Address,
}

/// Emitted when the current admin proposes a new admin.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminProposed {
    /// Current admin that made the proposal.
    #[topic]
    pub actor: Address,
    /// Proposed new admin.
    pub new_admin: Address,
}

/// Emitted when the pending admin accepts the transfer.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminTransferAccepted {
    /// New admin that accepted.
    #[topic]
    pub actor: Address,
    /// Previous admin that proposed the transfer.
    pub previous_admin: Address,
}

/// Emitted when the current admin cancels a pending proposal.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminProposalCancelled {
    /// Current admin that cancelled the proposal.
    #[topic]
    pub actor: Address,
    /// Pending admin whose proposal was cancelled.
    pub pending_admin: Address,
}

/// Emitted when the admin renounces permanently.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminRenounced {
    /// Admin that renounced.
    #[topic]
    pub actor: Address,
}

/// Install `admin` once. Fails with [`AdminError::AlreadyInitialized`] if the
/// admin slot already exists (including after renunciation).
pub fn init(env: &Env, admin: &Address) -> Result<(), AdminError> {
    if read_admin_slot(env).is_some() {
        return Err(AdminError::AlreadyInitialized);
    }
    env.storage()
        .instance()
        .set(&admin_key(env), &Some(admin.clone()));
    bump(env);
    env.events().publish_event(&AdminInitialized {
        actor: admin.clone(),
    });
    Ok(())
}

/// Return the current admin. Fails with [`AdminError::NotInitialized`] before
/// init and [`AdminError::AdminRenounced`] after renunciation.
pub fn admin(env: &Env) -> Result<Address, AdminError> {
    match read_admin_slot(env) {
        Some(Some(admin)) => Ok(admin),
        Some(None) => Err(AdminError::AdminRenounced),
        None => Err(AdminError::NotInitialized),
    }
}

/// Return the pending admin proposal, if any.
pub fn pending_admin(env: &Env) -> Option<Address> {
    env.storage()
        .instance()
        .get::<_, Option<Address>>(&pending_key(env))
        .flatten()
}

/// Require authorization from the current admin.
///
/// Returns [`AdminError::AdminRenounced`] after renunciation and
/// [`AdminError::NotInitialized`] before init.
pub fn require_admin(env: &Env) -> Result<Address, AdminError> {
    let admin = admin(env)?;
    admin.require_auth();
    Ok(admin)
}

/// Propose `new_admin` as the next admin. Requires the current admin auth.
///
/// Proposing the current admin is rejected. A new proposal replaces any
/// pending proposal.
pub fn propose(env: &Env, new_admin: &Address) -> Result<(), AdminError> {
    let current = require_admin(env)?;
    if new_admin == &current {
        return Err(AdminError::SameAdmin);
    }
    let pending = pending_key(env);
    env.storage()
        .instance()
        .set(&pending, &Some(new_admin.clone()));
    bump(env);
    env.events().publish_event(&AdminProposed {
        actor: current,
        new_admin: new_admin.clone(),
    });
    Ok(())
}

/// Accept a pending admin proposal. Requires the pending admin auth.
pub fn accept(env: &Env) -> Result<(), AdminError> {
    let pending = pending_admin(env).ok_or(AdminError::NoPendingAdmin)?;
    pending.require_auth();
    let previous_admin = admin(env)?;

    env.storage()
        .instance()
        .set(&admin_key(env), &Some(pending.clone()));
    env.storage().instance().remove(&pending_key(env));
    bump(env);
    env.events().publish_event(&AdminTransferAccepted {
        actor: pending,
        previous_admin,
    });
    Ok(())
}

/// Cancel a pending proposal. Requires the current admin auth.
pub fn cancel_proposal(env: &Env) -> Result<(), AdminError> {
    let current = require_admin(env)?;
    let pending = pending_admin(env).ok_or(AdminError::NoPendingAdmin)?;
    env.storage().instance().remove(&pending_key(env));
    bump(env);
    env.events().publish_event(&AdminProposalCancelled {
        actor: current,
        pending_admin: pending,
    });
    Ok(())
}

/// Permanently renounce the admin role. Requires the current admin auth and
/// explicit `confirm = true`. Any pending proposal is cleared.
pub fn renounce(env: &Env, confirm: bool) -> Result<(), AdminError> {
    let current = require_admin(env)?;
    if !confirm {
        return Err(AdminError::ConfirmationRequired);
    }

    env.storage()
        .instance()
        .set(&admin_key(env), &None::<Address>);
    env.storage().instance().remove(&pending_key(env));
    bump(env);
    env.events()
        .publish_event(&AdminRenounced { actor: current });
    Ok(())
}

// ---------------------------------------------------------------------------
// Test helper contract
// ---------------------------------------------------------------------------

/// Minimal contract exposing the shared admin functions for integration tests.
#[cfg(test)]
#[soroban_sdk::contract]
pub struct AdminHarness;

#[cfg(test)]
#[soroban_sdk::contractimpl]
impl AdminHarness {
    pub fn __constructor(env: Env, admin: Address) {
        init(&env, &admin).unwrap();
    }

    pub fn admin(env: Env) -> Result<Address, AdminError> {
        admin(&env)
    }

    pub fn pending_admin(env: Env) -> Option<Address> {
        pending_admin(&env)
    }

    pub fn propose_admin(env: Env, new_admin: Address) -> Result<(), AdminError> {
        propose(&env, &new_admin)
    }

    pub fn accept_admin(env: Env) -> Result<(), AdminError> {
        accept(&env)
    }

    pub fn cancel_admin_proposal(env: Env) -> Result<(), AdminError> {
        cancel_proposal(&env)
    }

    pub fn renounce_admin(env: Env, confirm: bool) -> Result<(), AdminError> {
        renounce(&env, confirm)
    }

    pub fn privileged(env: Env) -> Result<(), AdminError> {
        require_admin(&env).map(|_| ())
    }
}

#[cfg(test)]
mod test;
