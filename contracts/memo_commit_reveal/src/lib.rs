#![no_std]

//! `memo-commit-reveal` — a standalone Soroban primitive for the
//! commit-reveal pattern applied to payment memos, with committer
//! authorization and expiry-ledger cleanup (issue #1255).
//!
//! A payer commits the SHA-256 hash of a memo now, and reveals the memo
//! itself later. The committer is stored on the commitment, so only that
//! address may reveal or cancel it. Each commitment carries an expiry ledger;
//! after expiry anyone may clear it and reveal attempts fail cleanly with
//! [`Error::Expired`].

use quittance_storage_ttl::bump_persistent;
use soroban_sdk::{contract, contractimpl, Address, BytesN, Env, String, Vec};

mod hash;
mod types;

pub use crate::hash::{memo_hash, memo_hash_hex, MAX_MEMO_BYTES};
pub use crate::types::{
    CancelledEvent, Commitment, CommittedEvent, DataKey, Error, ExpiredClearedEvent, RevealedEvent,
    COMMITMENT_TTL_LEDGERS,
};

/// TTL bump parameters for persistent commitment entries.
///
/// Production retention: 17,280 ledgers = 1 day at 5-second ledger close.
/// Renew when 30 days remain (518,400 ledgers) and extend to 90 days
/// (1,555,200 ledgers), inside the network's 6,312,000-ledger `max_entry_ttl`.
/// This outlives the 120,960-ledger (7-day) logical commitment expiry.
pub const TTL_THRESHOLD: u32 = 30 * 17_280;
pub const TTL_LEDGERS: u32 = 90 * 17_280;

fn digest_of(env: &Env, memo: &String) -> Result<BytesN<32>, Error> {
    if memo.len() > MAX_MEMO_BYTES {
        return Err(Error::MemoTooLong);
    }
    Ok(env.crypto().sha256(&memo.to_bytes()).to_bytes())
}

fn load_count(env: &Env) -> u32 {
    env.storage().instance().get(&DataKey::Count).unwrap_or(0)
}

fn store_count(env: &Env, count: u32) {
    env.storage().instance().set(&DataKey::Count, &count);
}

fn load_commitment(env: &Env, hash: &BytesN<32>) -> Option<Commitment> {
    let key = DataKey::Commitment(hash.clone());
    let commitment: Option<Commitment> = env.storage().persistent().get(&key);
    if commitment.is_some() {
        bump_persistent(env, &key, TTL_THRESHOLD, TTL_LEDGERS);
    }
    commitment
}

fn remove_commitment(env: &Env, hash: &BytesN<32>, expires_at: u32) {
    env.storage()
        .persistent()
        .remove(&DataKey::Commitment(hash.clone()));

    let expiry_key = DataKey::Expiry(expires_at);
    if let Some(hashes) = env
        .storage()
        .persistent()
        .get::<_, Vec<BytesN<32>>>(&expiry_key)
    {
        let mut kept = Vec::new(env);
        for entry in hashes.iter() {
            if entry != *hash {
                kept.push_back(entry);
            }
        }
        if kept.is_empty() {
            env.storage().persistent().remove(&expiry_key);
        } else {
            env.storage().persistent().set(&expiry_key, &kept);
            bump_persistent(env, &expiry_key, TTL_THRESHOLD, TTL_LEDGERS);
        }
    }
}

/// Commit-reveal registry for payment memo hashes.
#[contract]
pub struct MemoCommitReveal;

#[contractimpl]
impl MemoCommitReveal {
    /// Commit to a memo hash as `committer`.
    ///
    /// Requires `committer` authorization. Returns `true` when the commitment
    /// was stored and `false` when the same hash was already pending.
    pub fn commit(env: Env, committer: Address, hash: BytesN<32>) -> bool {
        committer.require_auth();
        let key = DataKey::Commitment(hash.clone());
        if env.storage().persistent().has(&key) {
            return false;
        }

        let expires_at = env
            .ledger()
            .sequence()
            .saturating_add(COMMITMENT_TTL_LEDGERS);
        let commitment = Commitment {
            committer: committer.clone(),
            expires_at,
        };
        env.storage().persistent().set(&key, &commitment);
        bump_persistent(&env, &key, TTL_THRESHOLD, TTL_LEDGERS);

        let expiry_key = DataKey::Expiry(expires_at);
        let mut expiring: Vec<BytesN<32>> = env
            .storage()
            .persistent()
            .get(&expiry_key)
            .unwrap_or_else(|| Vec::new(&env));
        expiring.push_back(hash.clone());
        env.storage().persistent().set(&expiry_key, &expiring);
        bump_persistent(&env, &expiry_key, TTL_THRESHOLD, TTL_LEDGERS);

        let count = load_count(&env);
        store_count(&env, count.saturating_add(1));
        env.events().publish_event(&CommittedEvent {
            hash,
            committer,
            expires_at,
        });

        true
    }

    /// Reveal a memo. The stored committer must authorize the call.
    ///
    /// Returns `Ok(true)` on a match, `Ok(false)` when no commitment matches,
    /// and [`Error::Expired`] when the matching commitment has already passed
    /// its expiry ledger. An expired commitment is not consumed by the failed
    /// reveal; anyone may clear it with [`MemoCommitReveal::clear_expired`].
    pub fn reveal(env: Env, memo: String) -> Result<bool, Error> {
        let digest = digest_of(&env, &memo)?;
        let Some(commitment) = load_commitment(&env, &digest) else {
            return Ok(false);
        };

        if env.ledger().sequence() >= commitment.expires_at {
            return Err(Error::Expired);
        }

        commitment.committer.require_auth();
        remove_commitment(&env, &digest, commitment.expires_at);
        let count = load_count(&env);
        store_count(&env, count.saturating_sub(1));
        env.events().publish_event(&RevealedEvent {
            hash: digest,
            committer: commitment.committer,
        });

        Ok(true)
    }

    /// Return `true` when a hash is currently pending (including expired
    /// commitments that have not been cleared yet).
    pub fn is_committed(env: Env, hash: BytesN<32>) -> bool {
        env.storage().persistent().has(&DataKey::Commitment(hash))
    }

    /// Return the stored commitment for `hash`, if any.
    pub fn commitment(env: Env, hash: BytesN<32>) -> Option<Commitment> {
        env.storage().persistent().get(&DataKey::Commitment(hash))
    }

    /// Return the number of pending commitments.
    pub fn pending_count(env: Env) -> u32 {
        load_count(&env)
    }

    /// Cancel a pending commitment. The stored committer must authorize.
    ///
    /// Returns `true` when a commitment was removed and `false` when there
    /// was nothing to cancel.
    pub fn cancel(env: Env, hash: BytesN<32>) -> bool {
        let Some(commitment) = load_commitment(&env, &hash) else {
            return false;
        };
        commitment.committer.require_auth();

        remove_commitment(&env, &hash, commitment.expires_at);
        let count = load_count(&env);
        store_count(&env, count.saturating_sub(1));
        env.events().publish_event(&CancelledEvent {
            hash,
            committer: commitment.committer,
        });

        true
    }

    /// Clear a commitment whose expiry ledger has passed. Anyone may call
    /// this; it requires no authorization. Returns `true` when an expired
    /// commitment was removed.
    pub fn clear_expired(env: Env, hash: BytesN<32>) -> bool {
        let Some(commitment) = load_commitment(&env, &hash) else {
            return false;
        };
        if env.ledger().sequence() < commitment.expires_at {
            return false;
        }

        remove_commitment(&env, &hash, commitment.expires_at);
        let count = load_count(&env);
        store_count(&env, count.saturating_sub(1));
        env.events().publish_event(&ExpiredClearedEvent {
            hash,
            committer: commitment.committer,
        });

        true
    }
}

#[cfg(test)]
mod test;
