use admin_control::AdminError;
use quittance_storage_ttl::{bump_instance, bump_persistent};
use soroban_sdk::{panic_with_error, Address, Env};

use crate::types::{DataKey, DenyError};

pub(crate) const TTL_THRESHOLD: u32 = 100;
pub(crate) const TTL_LEDGERS: u32 = 120;

fn require_current_admin(env: &Env) -> Address {
    match admin_control::require_admin(env) {
        Ok(admin) => admin,
        Err(error) => panic_with_error!(env, error),
    }
}

pub(crate) fn deny(env: &Env, who: &Address) {
    let admin = require_current_admin(env);
    if &admin == who {
        panic_with_error!(env, DenyError::SelfDeny);
    }
    let key = DataKey::Denied(who.clone());
    env.storage().persistent().set(&key, &true);
    bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
    bump_instance(env, TTL_THRESHOLD, TTL_LEDGERS);
}

pub(crate) fn allow(env: &Env, who: &Address) {
    let _admin = require_current_admin(env);
    env.storage()
        .persistent()
        .remove(&DataKey::Denied(who.clone()));
    bump_instance(env, TTL_THRESHOLD, TTL_LEDGERS);
}

pub(crate) fn is_denied(env: &Env, who: &Address) -> bool {
    let key = DataKey::Denied(who.clone());
    let denied = env.storage().persistent().has(&key);
    if denied {
        bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
    }
    denied
}

#[allow(dead_code)]
fn _admin_error_marker(_: AdminError) {}
