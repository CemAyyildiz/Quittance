//! Shared dispute types and timing constants.
//!
//! Kept in a plain library crate so sibling contracts can share the exact
//! `DisputeOutcome` ABI type without linking another contract's exported
//! entry points into their wasm artifact.

#![no_std]

use soroban_sdk::contracttype;

/// Length of the post-funding dispute window, in seconds (7 days).
pub const DISPUTE_WINDOW_SECS: u64 = 7 * 24 * 60 * 60;

/// Maximum time an unresolved dispute can block funds before payers may
/// reclaim, in seconds (7 days).
pub const MAX_DISPUTE_DURATION: u64 = 7 * 24 * 60 * 60;

/// Basis-points denominator: 10_000 bps is 100%.
pub const BPS_DENOMINATOR: u32 = 10_000;

/// Outcome chosen by the resolver for a disputed invoice.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DisputeOutcome {
    /// Release the full escrowed amount to the seller.
    ReleaseToSeller,
    /// Return each contribution to the payer that made it.
    RefundToPayers,
    /// Give the seller `bps` basis points and return the rest to payers.
    Split(u32),
}
