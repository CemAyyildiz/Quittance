//! `receipt-counter-per-seller` — standalone Soroban contract: independent
//! per-seller receipt counter with caller authorization and TTL management.
//!
//! Issues a monotonically increasing receipt number to a seller, scoped to that
//! seller alone. Two sellers never share a sequence: advancing one seller's
//! counter leaves every other seller's counter untouched, so the primitive is
//! decoupled from any global counter.
//!
//! # What it does
//!
//! `next_receipt_no(seller)` returns the next receipt number for `seller` and
//! advances that seller's counter by one. The counter starts at zero ("nothing
//! issued yet"), so the first receipt number a seller ever receives is `1`.
//!
//! # Rules
//!
//! 1. **Authorization** — `next_receipt_no` requires the seller's signature.
//! 2. **Independence** — each seller owns a counter; issuing to one seller
//!    never changes another's.
//! 3. **Monotonicity** — a counter only ever moves forward by exactly one.
//! 4. **No overflow** — a counter at `u64::MAX` cannot be advanced and the
//!    call fails instead of wrapping around to zero.
//! 5. **No reseeding** — a counter must start at zero; a non-zero seed is
//!    rejected because it would let a seller skip receipt numbers.
//! 6. **TTL management** — each seller's counter is a persistent entry whose
//!    TTL is extended with `contracts/storage_ttl`.
//!
//! # Public API
//!
//! | Item | Type | Meaning |
//! |------|------|---------|
//! | `next_receipt_no(seller)` | `fn(Env, Address) -> Result<u64, CounterError>` | Issue the next receipt number to `seller` (seller auth required). |
//! | `last_receipt_no(seller)` | `fn(Env, Address) -> u64` | Read the last number issued to `seller` (0 when none). |
//! | `peek_next_receipt_no(seller)` | `fn(Env, Address) -> Result<u64, CounterError>` | Read the number that would be issued next, without advancing. |
//! | `CounterError` | `enum` | Stable error codes with `#[repr(u32)]` discriminants. |
//!
//! # License
//!
//! MIT — see `LICENSE` at the repository root.

#![no_std]
#![deny(unsafe_code)]

mod counter;
mod storage;
mod types;

pub use crate::counter::{next_after, upcoming, validate_seed};
pub use crate::storage::{TTL_LEDGERS, TTL_THRESHOLD};
pub use crate::types::{CounterError, DataKey, FIRST_RECEIPT_NO};

use soroban_sdk::{contract, contractimpl, Address, Env};

/// Independent per-seller receipt counter.
#[contract]
pub struct ReceiptCounterPerSeller;

#[contractimpl]
impl ReceiptCounterPerSeller {
    /// Issue the next receipt number to `seller` and advance that seller's
    /// counter.
    ///
    /// Requires `seller` authorization. Returns
    /// [`CounterError::CounterOverflow`] if the seller's counter has already
    /// reached `u64::MAX`.
    pub fn next_receipt_no(env: Env, seller: Address) -> Result<u64, CounterError> {
        seller.require_auth();
        let current = storage::last_issued(&env, &seller);
        let next = next_after(current)?;
        storage::set_last_issued(&env, &seller, next);
        Ok(next)
    }

    /// Return the last receipt number issued to `seller`, or `0` when the
    /// seller has not been issued one yet.
    pub fn last_receipt_no(env: Env, seller: Address) -> u64 {
        storage::last_issued(&env, &seller)
    }

    /// Return the receipt number that `next_receipt_no` would issue to
    /// `seller` right now, without advancing the counter.
    ///
    /// Returns [`CounterError::CounterOverflow`] if the counter has already
    /// reached `u64::MAX`.
    pub fn peek_next_receipt_no(env: Env, seller: Address) -> Result<u64, CounterError> {
        let current = storage::last_issued(&env, &seller);
        upcoming(current)
    }
}
