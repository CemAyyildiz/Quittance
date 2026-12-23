use quittance_storage_ttl::{bump_instance, bump_persistent};
use soroban_sdk::{Address, Env};

use crate::DataKey;

pub(crate) const TTL_THRESHOLD: u32 = 100;
pub(crate) const TTL_LEDGERS: u32 = 120;

pub(crate) fn set_suspended(env: &Env, seller: &Address, suspended: bool) {
    let key = DataKey::Seller(seller.clone());
    if suspended {
        env.storage().persistent().set(&key, &true);
        bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
    } else {
        env.storage().persistent().remove(&key);
    }
    bump_instance(env, TTL_THRESHOLD, TTL_LEDGERS);
}

pub(crate) fn is_suspended(env: &Env, seller: &Address) -> bool {
    let key = DataKey::Seller(seller.clone());
    let suspended: bool = env.storage().persistent().get(&key).unwrap_or(false);
    if suspended {
        bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
    }
    suspended
}
