use soroban_sdk::{contracterror, contracttype, BytesN, Symbol};

/// Invoice statuses recorded by this log.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Pending,
    Paid,
    Expired,
    Cancelled,
}

/// One immutable entry in an invoice's status history.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Transition {
    pub from: Status,
    pub to: Status,
    /// Ledger close time, in Unix seconds, recorded by the contract.
    pub at: u64,
}

#[contracttype]
#[derive(Clone)]
pub(crate) enum DataKey {
    /// Legacy administrator slot; retained after moving admin state to the
    /// namespaced shared admin control.
    #[allow(dead_code)]
    Admin,
    /// Legacy v1 key: Symbol invoice id. Retained so v2 keys cannot collide
    /// with the old layout.
    #[allow(dead_code)]
    History(Symbol),
    /// v2 key: 32-byte invoice key derived from domain, network id and id.
    HistoryV2(BytesN<32>),
}

/// Errors returned when a transition cannot be appended.
#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// A status must change to produce a history entry.
    UnchangedStatus = 1,
    /// The next entry must start at the previous entry's destination.
    DisconnectedTransition = 2,
    /// The admin renounced; appending is permanently disabled.
    AdminRenounced = 3,
}
