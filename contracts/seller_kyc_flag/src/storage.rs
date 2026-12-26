use quittance_storage_ttl::{bump_instance, bump_persistent};
use soroban_sdk::{Address, Env};

use crate::types::DataKey;

// Bump both the per-seller flag and instance entries while the flag is used.
pub(crate) const BUMP_THRESHOLD: u32 = 30 * 17_280;
pub(crate) const BUMP_TO: u32 = 90 * 17_280;

pub(crate) fn set_verified(env: &Env, seller: &Address, verified: bool) {
    let key = DataKey::Verified(seller.clone());
    env.storage().persistent().set(&key, &verified);
    bump_persistent(env, &key, BUMP_THRESHOLD, BUMP_TO);
    bump_instance(env, BUMP_THRESHOLD, BUMP_TO);
}

pub(crate) fn is_verified(env: &Env, seller: &Address) -> bool {
    let key = DataKey::Verified(seller.clone());
    let verified = env.storage().persistent().get(&key).unwrap_or(false);
    if env.storage().persistent().has(&key) {
        bump_persistent(env, &key, BUMP_THRESHOLD, BUMP_TO);
    }
    verified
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
