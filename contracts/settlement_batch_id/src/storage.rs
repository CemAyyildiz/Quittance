//! Persistent-storage accessors for `settlement-batch-id`.
//!
//! Every batch is stored in its own persistent entry keyed by the seller and
//! the batch id (issue #1255). The global batch counter lives in a persistent
//! entry as well and its TTL is extended on every mutation.

use crate::types::{Batch, DataKey};
use quittance_storage_ttl::bump_persistent;
use soroban_sdk::{Address, Env, Symbol};

// Production retention: 17,280 ledgers = 1 day at 5-second ledger close.
// Renew when 30 days remain (518,400 ledgers) and extend to 90 days
// (1,555,200 ledgers), inside the network's 6,312,000-ledger max_entry_ttl.
pub const TTL_THRESHOLD: u32 = 30 * 17_280;
pub const TTL_LEDGERS: u32 = 90 * 17_280;

/// Read and extend the TTL of the batch stored for `(seller, batch_id)`.
pub fn batch(env: &Env, seller: &Address, batch_id: &Symbol) -> Option<Batch> {
    let key = DataKey::BatchV3(seller.clone(), batch_id.clone());
    let stored = env.storage().persistent().get(&key);
    if stored.is_some() {
        bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
    }
    stored
}

/// Persist a batch for `(seller, batch_id)` in its own persistent entry.
pub fn set_batch(env: &Env, seller: &Address, batch_id: &Symbol, batch: &Batch) {
    let key = DataKey::BatchV3(seller.clone(), batch_id.clone());
    env.storage().persistent().set(&key, batch);
    bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
}

/// Read the number of batches started so far.
pub fn batch_count(env: &Env) -> u32 {
    env.storage()
        .persistent()
        .get(&DataKey::BatchCountV3)
        .unwrap_or(0)
}

/// Increment and return the number of batches started so far.
pub fn increment_batch_count(env: &Env) -> u32 {
    let count = batch_count(env) + 1;
    env.storage()
        .persistent()
        .set(&DataKey::BatchCountV3, &count);
    bump_persistent(env, &DataKey::BatchCountV3, TTL_THRESHOLD, TTL_LEDGERS);
    count
}
