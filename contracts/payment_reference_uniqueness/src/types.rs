//! Storage keys, contract errors, and events for
//! `payment-reference-uniqueness`.

use soroban_sdk::{contracterror, contractevent, contracttype, Address, Symbol};

/// Keys used by the contract's storage.
///
/// Claims are scoped to the claimant and keyed by `(claimant, reference)`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// A reference that has been claimed by a specific claimant.
    Claim(Address, Symbol),
    /// Number of claimed references (global bookkeeping count).
    Count,
}

/// Errors returned by [`crate::PaymentReferenceUniqueness`].
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The reference was already claimed by this claimant.
    AlreadyClaimed = 1,
    /// The claimant does not hold this reference.
    NotClaimed = 2,
}

/// Emitted whenever a reference is claimed for the first time.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReferenceClaimedEvent {
    /// The claimant that owns the reference.
    #[topic]
    pub claimant: Address,
    /// The reference that was claimed.
    pub reference: Symbol,
}

/// Emitted whenever a claimant releases a previously claimed reference.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReferenceReleasedEvent {
    /// The claimant that released the reference.
    #[topic]
    pub claimant: Address,
    /// The reference that was released.
    pub reference: Symbol,
}
