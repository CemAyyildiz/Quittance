use quittance_storage_ttl::{bump_instance, bump_persistent};
use soroban_sdk::{BytesN, Env, Vec};

use crate::types::{DataKey, Transition};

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
        bump_persistent(env, &key, BUMP_THRESHOLD, BUMP_TO);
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
    bump_persistent(env, &key, BUMP_THRESHOLD, BUMP_TO);
    bump_instance(env, BUMP_THRESHOLD, BUMP_TO);
}

#[cfg(test)]
mod ttl_tests {
    use super::{BUMP_THRESHOLD, BUMP_TO};

    #[test]
    fn ttl_constants_use_production_retention() {
        assert_eq!(BUMP_THRESHOLD, 30 * 17_280);
        assert_eq!(BUMP_TO, 90 * 17_280);
        const {
            assert!(BUMP_TO <= 6_312_000);
            assert!(BUMP_TO > BUMP_THRESHOLD);
        }
    }
}
