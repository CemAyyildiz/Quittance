//! Persistent storage helpers with TTL extension.

use crate::types::{DataKey, Subscription};
use soroban_sdk::Env;

const TTL_LOW_THRESHOLD: u32 = 120;
const TTL_EXTEND_TO: u32 = 1200;

pub fn next_id(env: &Env) -> u64 {
    let key = DataKey::NextId;
    let id: u64 = env.storage().persistent().get(&key).unwrap_or(0);
    env.storage().persistent().set(&key, &(id + 1));
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_LOW_THRESHOLD, TTL_EXTEND_TO);
    id
}

pub fn get(env: &Env, id: u64) -> Option<Subscription> {
    env.storage().persistent().get(&DataKey::Subscription(id))
}

pub fn set(env: &Env, sub: &Subscription) {
    let key = DataKey::Subscription(sub.id);
    env.storage().persistent().set(&key, sub);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_LOW_THRESHOLD, TTL_EXTEND_TO);
}
