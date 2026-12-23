//! Persistent-storage accessors for `receipt-counter-per-seller`.
//!
//! Counters live in one persistent entry per seller and their TTL is bumped
//! on every write and access through the shared `quittance-storage-ttl`
//! helper crate (issue #1255).

use crate::types::DataKey;
use quittance_storage_ttl::bump_persistent;
use soroban_sdk::{Address, Env};

/// Extend the entry when its remaining TTL is at or below this threshold.
pub const TTL_THRESHOLD: u32 = 100;
/// Ledgers added when the TTL is bumped.
pub const TTL_LEDGERS: u32 = 120;

/// Read the last receipt number issued for `seller` (0 when none yet).
pub fn last_issued(env: &Env, seller: &Address) -> u64 {
    let key = DataKey::Counter(seller.clone());
    let value = env.storage().persistent().get(&key).unwrap_or(0);
    if env.storage().persistent().has(&key) {
        bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
    }
    value
}

/// Persist the last receipt number issued for `seller` in its own persistent
/// entry and extend that entry's TTL.
pub fn set_last_issued(env: &Env, seller: &Address, value: u64) {
    let key = DataKey::Counter(seller.clone());
    env.storage().persistent().set(&key, &value);
    bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
}
