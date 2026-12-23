//! Instance-storage accessors for `fee-tier-lookup`.

use crate::types::{DataKey, Tier};
use quittance_storage_ttl::bump_instance;
use soroban_sdk::{Env, Vec};

pub const TTL_THRESHOLD: u32 = 100;
pub const TTL_LEDGERS: u32 = 120;

/// Persist the full tier list and bump the instance TTL.
pub fn set_tiers(env: &Env, tiers: &Vec<Tier>) {
    env.storage().instance().set(&DataKey::Tiers, tiers);
    bump_instance(env, TTL_THRESHOLD, TTL_LEDGERS);
}

/// Read the stored tier list (empty when nothing has been configured).
pub fn tiers(env: &Env) -> Vec<Tier> {
    env.storage()
        .instance()
        .get(&DataKey::Tiers)
        .unwrap_or_else(|| Vec::new(env))
}
