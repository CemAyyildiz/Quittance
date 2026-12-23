//! Persistent storage helpers with TTL extension.

use crate::types::{DataKey, Subscription};
use soroban_sdk::Env;

/// About 30 days of ledgers at 5 seconds per ledger.
const TTL_LOW_THRESHOLD: u32 = 30 * 17_280;
/// About 90 days of ledgers at 5 seconds per ledger.
const TTL_EXTEND_TO: u32 = 90 * 17_280;

fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_LOW_THRESHOLD, TTL_EXTEND_TO);
}

pub fn next_id(env: &Env) -> u64 {
    let key = DataKey::NextId;
    let id: u64 = env.storage().instance().get(&key).unwrap_or(0);
    env.storage().instance().set(&key, &(id + 1));
    extend_instance(env);
    id
}

pub fn get(env: &Env, id: u64) -> Option<Subscription> {
    let key = DataKey::Subscription(id);
    let sub: Option<Subscription> = env.storage().persistent().get(&key);
    if sub.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_LOW_THRESHOLD, TTL_EXTEND_TO);
        extend_instance(env);
    }
    sub
}

pub fn set(env: &Env, sub: &Subscription) {
    let key = DataKey::Subscription(sub.id);
    env.storage().persistent().set(&key, sub);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_LOW_THRESHOLD, TTL_EXTEND_TO);
    extend_instance(env);
}
