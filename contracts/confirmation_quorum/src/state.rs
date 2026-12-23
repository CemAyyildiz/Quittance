use soroban_sdk::{Address, BytesN, Env, Vec};

use crate::types::{ConfirmationRecord, DataKey, DEFAULT_VALIDITY_LEDGERS};

/// Same 30/90 day TTL convention as the other Quittance contracts.
const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_EXTEND_TO: u32 = 90 * 17_280;

/// Return whether the quorum has already been configured.
pub fn is_initialized(env: &Env) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::Initialized)
        .unwrap_or(false)
}

/// Mark the quorum as configured.
pub fn set_initialized(env: &Env) {
    let key = DataKey::Initialized;
    env.storage().persistent().set(&key, &true);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Return the admin address, or `None` when the quorum is not configured.
pub fn admin(env: &Env) -> Option<Address> {
    env.storage().persistent().get(&DataKey::Admin)
}

/// Store the admin address.
pub fn set_admin(env: &Env, admin: &Address) {
    let key = DataKey::Admin;
    env.storage().persistent().set(&key, admin);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Return the pending administrator, if a transfer was proposed.
pub fn pending_admin(env: &Env) -> Option<Address> {
    env.storage().persistent().get(&DataKey::PendingAdmin)
}

/// Store the pending administrator.
pub fn set_pending_admin(env: &Env, admin: &Address) {
    let key = DataKey::PendingAdmin;
    env.storage().persistent().set(&key, admin);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Clear a pending administrator transfer.
pub fn clear_pending_admin(env: &Env) {
    env.storage().persistent().remove(&DataKey::PendingAdmin);
}

/// Return the configured observer set, or an empty set when not configured.
pub fn observers(env: &Env) -> Vec<Address> {
    env.storage()
        .persistent()
        .get(&DataKey::Observers)
        .unwrap_or_else(|| Vec::new(env))
}

/// Store the configured observer set.
pub fn set_observers(env: &Env, observers: &Vec<Address>) {
    let key = DataKey::Observers;
    env.storage().persistent().set(&key, observers);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Return the stored threshold, or `0` when not configured.
pub fn threshold(env: &Env) -> u32 {
    env.storage()
        .persistent()
        .get(&DataKey::Threshold)
        .unwrap_or(0)
}

/// Store the threshold.
pub fn set_threshold(env: &Env, threshold: u32) {
    let key = DataKey::Threshold;
    env.storage().persistent().set(&key, &threshold);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Return the configured confirmation validity period in ledgers.
pub fn validity_period(env: &Env) -> u32 {
    env.storage()
        .persistent()
        .get(&DataKey::ValidityPeriod)
        .unwrap_or(DEFAULT_VALIDITY_LEDGERS)
}

/// Store the confirmation validity period in ledgers.
pub fn set_validity_period(env: &Env, validity_period: u32) {
    let key = DataKey::ValidityPeriod;
    env.storage().persistent().set(&key, &validity_period);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Return the current generation of an observer.
pub fn observer_epoch(env: &Env, observer: &Address) -> u32 {
    env.storage()
        .persistent()
        .get(&DataKey::ObserverEpoch(observer.clone()))
        .unwrap_or(0)
}

/// Bump an observer's generation, invalidating all their earlier confirmations.
pub fn bump_observer_epoch(env: &Env, observer: &Address) {
    let key = DataKey::ObserverEpoch(observer.clone());
    let next = observer_epoch(env, observer).saturating_add(1);
    env.storage().persistent().set(&key, &next);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Return the stored confirmation record for `reference` and `observer`.
pub fn confirmation(
    env: &Env,
    reference: &BytesN<32>,
    observer: &Address,
) -> Option<ConfirmationRecord> {
    env.storage()
        .persistent()
        .get(&DataKey::Confirmation(reference.clone(), observer.clone()))
}

/// Record one confirmation at `ledger` and extend its TTL.
pub fn record_confirmation(env: &Env, reference: &BytesN<32>, observer: &Address, ledger: u32) {
    let key = DataKey::Confirmation(reference.clone(), observer.clone());
    let record = ConfirmationRecord {
        ledger,
        epoch: observer_epoch(env, observer),
    };
    env.storage().persistent().set(&key, &record);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Remove a confirmation record.
pub fn remove_confirmation(env: &Env, reference: &BytesN<32>, observer: &Address) {
    env.storage()
        .persistent()
        .remove(&DataKey::Confirmation(reference.clone(), observer.clone()));
}
