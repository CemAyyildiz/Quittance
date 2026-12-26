use soroban_sdk::{Address, BytesN, Env};

use crate::types::{DataKey, EscrowRecord};

const TTL_THRESHOLD: u32 = 30 * 17_280;
const TTL_EXTEND_TO: u32 = 90 * 17_280;

/// Return the escrow record for `invoice_key`, if it exists.
pub fn invoice(env: &Env, invoice_key: &BytesN<32>) -> Option<EscrowRecord> {
    let key = DataKey::Invoice(invoice_key.clone());
    let record: Option<EscrowRecord> = env.storage().persistent().get(&key);
    if record.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    record
}

/// Return whether an escrow exists for `invoice_key`.
pub fn has_invoice(env: &Env, invoice_key: &BytesN<32>) -> bool {
    env.storage()
        .persistent()
        .has(&DataKey::Invoice(invoice_key.clone()))
}

/// Store an escrow record and extend its TTL.
pub fn set_invoice(env: &Env, invoice_key: &BytesN<32>, record: &EscrowRecord) {
    let key = DataKey::Invoice(invoice_key.clone());
    env.storage().persistent().set(&key, record);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Return the contribution amount from `payer` for `invoice_key`.
pub fn contribution(env: &Env, invoice_key: &BytesN<32>, payer: &Address) -> i128 {
    let key = DataKey::Contribution(invoice_key.clone(), payer.clone());
    let amount: Option<i128> = env.storage().persistent().get(&key);
    if amount.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    amount.unwrap_or(0)
}

/// Store a contribution amount and extend its TTL.
pub fn set_contribution(env: &Env, invoice_key: &BytesN<32>, payer: &Address, amount: i128) {
    let key = DataKey::Contribution(invoice_key.clone(), payer.clone());
    env.storage().persistent().set(&key, &amount);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Extend the TTL of one contribution entry, if it exists.
pub fn extend_contribution_ttl(env: &Env, invoice_key: &BytesN<32>, payer: &Address) {
    let key = DataKey::Contribution(invoice_key.clone(), payer.clone());
    if env.storage().persistent().has(&key) {
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

/// Extend the TTL of the escrow invoice entry.
pub fn extend_invoice_ttl(env: &Env, invoice_key: &BytesN<32>) -> bool {
    let key = DataKey::Invoice(invoice_key.clone());
    if !env.storage().persistent().has(&key) {
        return false;
    }
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    true
}

/// Mark deferred split or refund claims as claimable for an invoice.
pub fn set_claimable(env: &Env, invoice_key: &BytesN<32>, claimable: bool) {
    let key = DataKey::Claimable(invoice_key.clone());
    if claimable {
        env.storage().persistent().set(&key, &true);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    } else {
        env.storage().persistent().remove(&key);
    }
}

/// Return whether deferred claims are enabled for an invoice.
pub fn is_claimable(env: &Env, invoice_key: &BytesN<32>) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::Claimable(invoice_key.clone()))
        .unwrap_or(false)
}

/// Extend the instance TTL that stores the dispute contract address.
pub fn extend_instance_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}
