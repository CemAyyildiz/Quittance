use admin_control::AdminError;
use quittance_storage_ttl::{bump_instance, bump_persistent};
use soroban_sdk::{panic_with_error, Address, Env};

use crate::types::{DataKey, DenyError};

// Production retention: 17,280 ledgers = 1 day at 5-second ledger close.
// Renew when 30 days remain (518,400 ledgers) and extend to 90 days
// (1,555,200 ledgers), well inside the network's 6,312,000-ledger
// max_entry_ttl.
pub(crate) const TTL_THRESHOLD: u32 = 30 * 17_280;
pub(crate) const TTL_LEDGERS: u32 = 90 * 17_280;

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

#[cfg(test)]
mod ttl_tests {
    use super::{TTL_LEDGERS, TTL_THRESHOLD};

    #[test]
    fn ttl_constants_use_production_retention() {
        assert_eq!(TTL_THRESHOLD, 30 * 17_280);
        assert_eq!(TTL_LEDGERS, 90 * 17_280);
        const {
            assert!(TTL_LEDGERS <= 6_312_000);
            assert!(TTL_LEDGERS > TTL_THRESHOLD);
        }
    }
}
