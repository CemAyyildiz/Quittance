#![no_std]

//! `payment-reference-uniqueness` — a standalone Soroban primitive that
//! enforces per-claimant uniqueness of payment reference strings, with
//! caller authorization, release, and TTL management (issue #1255).

use quittance_storage_ttl::{bump_instance, bump_persistent};
use soroban_sdk::{contract, contractimpl, Address, Env, Symbol};

mod reference;
mod types;

pub use crate::reference::{has_valid_charset, is_valid_reference, MAX_REFERENCE_LEN};
pub use crate::types::{DataKey, Error, ReferenceClaimedEvent, ReferenceReleasedEvent};

/// TTL bump parameters for persistent claim entries.
///
/// Production retention: 17,280 ledgers = 1 day at 5-second ledger close.
/// Renew when 30 days remain (518,400 ledgers) and extend to 90 days
/// (1,555,200 ledgers), inside the network's 6,312,000-ledger `max_entry_ttl`.
pub const TTL_THRESHOLD: u32 = 30 * 17_280;
pub const TTL_LEDGERS: u32 = 90 * 17_280;

fn load_count(env: &Env) -> u32 {
    env.storage().instance().get(&DataKey::Count).unwrap_or(0)
}

fn store_count(env: &Env, count: u32) {
    env.storage().instance().set(&DataKey::Count, &count);
    bump_instance(env, TTL_THRESHOLD, TTL_LEDGERS);
}

/// Claim `reference` for `claimant`. The caller must have authorized the
/// claimant address.
fn claim(env: &Env, claimant: &Address, reference: &Symbol) -> Result<bool, Error> {
    let key = DataKey::Claim(claimant.clone(), reference.clone());
    if env.storage().persistent().has(&key) {
        return Ok(false);
    }

    env.storage().persistent().set(&key, &true);
    bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
    let count = load_count(env);
    store_count(env, count.saturating_add(1));
    env.events().publish_event(&ReferenceClaimedEvent {
        claimant: claimant.clone(),
        reference: reference.clone(),
    });

    Ok(true)
}

/// Per-claimant uniqueness registry for payment references.
#[contract]
pub struct PaymentReferenceUniqueness;

#[contractimpl]
impl PaymentReferenceUniqueness {
    /// Claim a payment reference for `claimant`. Requires claimant auth.
    ///
    /// Returns `true` when the reference was free for this claimant and
    /// `false` when it had already been claimed by them.
    pub fn claim_reference(env: Env, claimant: Address, reference: Symbol) -> bool {
        claimant.require_auth();
        claim(&env, &claimant, &reference).unwrap_or(false)
    }

    /// Claim a payment reference, reporting failures as a contract error.
    pub fn claim_reference_checked(
        env: Env,
        claimant: Address,
        reference: Symbol,
    ) -> Result<(), Error> {
        claimant.require_auth();
        if claim(&env, &claimant, &reference)? {
            Ok(())
        } else {
            Err(Error::AlreadyClaimed)
        }
    }

    /// Release a reference previously claimed by `claimant`. Requires auth.
    ///
    /// Returns `true` when the claim was removed and `false` when the
    /// claimant did not hold the reference.
    pub fn release(env: Env, claimant: Address, reference: Symbol) -> bool {
        claimant.require_auth();
        let key = DataKey::Claim(claimant.clone(), reference.clone());
        if !env.storage().persistent().has(&key) {
            return false;
        }

        env.storage().persistent().remove(&key);
        let count = load_count(&env);
        store_count(&env, count.saturating_sub(1));
        env.events().publish_event(&ReferenceReleasedEvent {
            claimant,
            reference,
        });
        true
    }

    /// Return `true` when `claimant` currently holds `reference`.
    pub fn is_claimed(env: Env, claimant: Address, reference: Symbol) -> bool {
        let key = DataKey::Claim(claimant, reference);
        let held = env.storage().persistent().has(&key);
        if held {
            bump_persistent(&env, &key, TTL_THRESHOLD, TTL_LEDGERS);
        }
        held
    }

    /// Return the number of claimed references across all claimants.
    pub fn claimed_count(env: Env) -> u32 {
        load_count(&env)
    }
}

#[cfg(test)]
mod test;
