use soroban_sdk::{BytesN, Env, Vec};

use crate::types::{DataKey, Transition};

// Bump both the per-invoice history and instance entries while the log is used.
// Persistent entries can be restored if they later become archived.
const BUMP_THRESHOLD: u32 = 30 * 17_280;
const BUMP_TO: u32 = 90 * 17_280;

pub(crate) fn load(env: &Env, invoice_key: &BytesN<32>) -> Vec<Transition> {
    let key = DataKey::HistoryV2(invoice_key.clone());
    let history = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| Vec::new(env));
    if env.storage().persistent().has(&key) {
        env.storage()
            .persistent()
            .extend_ttl(&key, BUMP_THRESHOLD, BUMP_TO);
    }
    history
}

pub(crate) fn append(
    env: &Env,
    invoice_key: &BytesN<32>,
    entry: Transition,
    mut history: Vec<Transition>,
) {
    let key = DataKey::HistoryV2(invoice_key.clone());
    history.push_back(entry);
    env.storage().persistent().set(&key, &history);
    env.storage()
        .persistent()
        .extend_ttl(&key, BUMP_THRESHOLD, BUMP_TO);
    env.storage().instance().extend_ttl(BUMP_THRESHOLD, BUMP_TO);
}
