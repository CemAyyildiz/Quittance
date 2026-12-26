//! Instance-storage accessors for `fee-tier-lookup`.

use crate::types::{DataKey, Tier};
use quittance_storage_ttl::bump_instance;
use soroban_sdk::{Env, Vec};

// Production retention: 17,280 ledgers = 1 day at 5-second ledger close.
// Renew when 30 days remain (518,400 ledgers) and extend to 90 days
// (1,555,200 ledgers), inside the network's 6,312,000-ledger max_entry_ttl.
pub const TTL_THRESHOLD: u32 = 30 * 17_280;
pub const TTL_LEDGERS: u32 = 90 * 17_280;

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
