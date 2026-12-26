#![no_std]

//! `sliding-window-counter` — a standalone Soroban primitive that counts
//! events inside a sliding ledger window, scoped per owner with
//! authorization, bounded history, and persistent storage (issue #1255).

use quittance_storage_ttl::bump_persistent;
use soroban_sdk::{contract, contractimpl, Address, Env, Vec};

mod types;
mod window;

pub use crate::types::{ClearedEvent, DataKey, PrunedEvent, RecordedEvent, MAX_RECORDS};
pub use crate::window::{count_in_window, is_in_window, is_prunable, window_start};

/// TTL bump parameters for persistent per-owner record entries.
///
/// Production retention: 17,280 ledgers = 1 day at 5-second ledger close.
/// Renew when 30 days remain (518,400 ledgers) and extend to 90 days
/// (1,555,200 ledgers), inside the network's 6,312,000-ledger `max_entry_ttl`.
pub const TTL_THRESHOLD: u32 = 30 * 17_280;
pub const TTL_LEDGERS: u32 = 90 * 17_280;

fn load_records(env: &Env, owner: &Address) -> Vec<u32> {
    let key = DataKey::Records(owner.clone());
    let records: Vec<u32> = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| Vec::new(env));
    if env.storage().persistent().has(&key) {
        bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
    }
    records
}

fn store_records(env: &Env, owner: &Address, records: &Vec<u32>) {
    let key = DataKey::Records(owner.clone());
    env.storage().persistent().set(&key, records);
    bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
}

/// Generic sliding ledger-window event counter, one stream per owner.
#[contract]
pub struct SlidingWindowCounter;

#[contractimpl]
impl SlidingWindowCounter {
    /// Record an event that happened in `ledger` for `owner`. Requires owner
    /// authorization.
    ///
    /// The stored history is bounded to [`MAX_RECORDS`]. When adding the new
    /// event would exceed the bound, the oldest record(s) — including a record
    /// sitting exactly at the bound — are dropped automatically. Returns the
    /// number of records now stored for `owner`.
    pub fn record(env: Env, owner: Address, ledger: u32) -> u32 {
        owner.require_auth();
        let mut records = load_records(&env, &owner);
        records.push_back(ledger);

        let mut pruned = 0_u32;
        if records.len() > MAX_RECORDS {
            pruned = records.len() - MAX_RECORDS;
            let mut kept = Vec::new(&env);
            for (index, entry) in records.iter().enumerate() {
                if index >= pruned as usize {
                    kept.push_back(entry);
                }
            }
            records = kept;
        }

        let total = records.len();
        store_records(&env, &owner, &records);
        env.events().publish_event(&RecordedEvent {
            owner,
            ledger,
            total,
            pruned,
        });

        total
    }

    /// Count the recorded events for `owner` that fall inside the window
    /// ending at `current_ledger`.
    pub fn count_in_window(env: Env, owner: Address, current_ledger: u32, window: u32) -> u32 {
        let records = load_records(&env, &owner);
        window::count_in_window(records.iter(), current_ledger, window)
    }

    /// Return the total number of recorded events for `owner`.
    pub fn total(env: Env, owner: Address) -> u32 {
        load_records(&env, &owner).len()
    }

    /// Drop the events for `owner` that fell out of the window. Requires
    /// owner authorization. Records exactly at the window start stay.
    pub fn prune(env: Env, owner: Address, current_ledger: u32, window: u32) -> u32 {
        owner.require_auth();
        let records = load_records(&env, &owner);
        let mut kept = Vec::new(&env);
        let mut removed = 0_u32;

        for ledger in records.iter() {
            if window::is_prunable(ledger, current_ledger, window) {
                removed = removed.saturating_add(1);
            } else {
                kept.push_back(ledger);
            }
        }

        let remaining = kept.len();
        store_records(&env, &owner, &kept);
        env.events().publish_event(&PrunedEvent {
            owner,
            removed,
            remaining,
        });

        remaining
    }

    /// Remove every recorded event for `owner`. Requires owner authorization.
    pub fn clear(env: Env, owner: Address) -> u32 {
        owner.require_auth();
        let records = load_records(&env, &owner);
        let removed = records.len();

        store_records(&env, &owner, &Vec::<u32>::new(&env));
        env.events().publish_event(&ClearedEvent { owner, removed });

        removed
    }
}

#[cfg(test)]
mod test;
