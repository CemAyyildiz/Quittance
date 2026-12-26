use quittance_storage_ttl::{bump_instance, bump_persistent};
use soroban_sdk::{Address, Env};

use crate::DataKey;

// Production retention: 17,280 ledgers = 1 day at 5-second ledger close.
// Renew when 30 days remain (518,400 ledgers) and extend to 90 days
// (1,555,200 ledgers), inside the network's 6,312,000-ledger max_entry_ttl.
pub(crate) const TTL_THRESHOLD: u32 = 30 * 17_280;
pub(crate) const TTL_LEDGERS: u32 = 90 * 17_280;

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
