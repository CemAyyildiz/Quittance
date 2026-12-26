//! Storage keys and events for `sliding-window-counter`.

use soroban_sdk::{contractevent, contracttype, Address};

/// Maximum number of event ledgers kept per owner. Older entries are pruned
/// automatically when the bound is reached.
pub const MAX_RECORDS: u32 = 64;

/// Keys used by the contract's persistent storage, scoped per owner.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// The recorded event ledgers for an owner, in insertion order.
    Records(Address),
}

/// Emitted for every recorded event.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecordedEvent {
    /// Owner whose counter recorded the event.
    #[topic]
    pub owner: Address,
    /// Ledger the event was recorded at.
    pub ledger: u32,
    /// Total number of events recorded for this owner.
    pub total: u32,
    /// Number of oldest records dropped automatically to stay bounded.
    pub pruned: u32,
}

/// Emitted when old events are pruned.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PrunedEvent {
    /// Owner whose records were pruned.
    #[topic]
    pub owner: Address,
    /// Number of events that were removed.
    pub removed: u32,
    /// Number of events that are still stored.
    pub remaining: u32,
}

/// Emitted when all events are cleared.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ClearedEvent {
    /// Owner whose records were cleared.
    #[topic]
    pub owner: Address,
    /// Number of events that were removed.
    pub removed: u32,
}
