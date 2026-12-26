//! Storage keys, contract errors, and events for `memo-commit-reveal`.

use soroban_sdk::{contracterror, contractevent, contracttype, Address, BytesN};

/// Keys used by the contract's storage.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// A pending commitment for a specific memo hash.
    Commitment(BytesN<32>),
    /// Index of commitments expiring at a given ledger sequence.
    Expiry(u32),
    /// Number of pending commitments.
    Count,
}

/// A stored commitment: who committed and when it expires.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Commitment {
    /// Address that created the commitment and is allowed to reveal/cancel.
    pub committer: Address,
    /// Ledger sequence at or after which the commitment has expired and any
    /// caller may clear it.
    pub expires_at: u32,
}

/// Default number of ledgers a commitment remains active after `commit`.
pub const COMMITMENT_TTL_LEDGERS: u32 = 120_960;

/// Errors returned by [`crate::MemoCommitReveal`].
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The memo was longer than [`crate::MAX_MEMO_BYTES`].
    MemoTooLong = 1,
    /// The commitment has passed its expiry ledger.
    Expired = 2,
}

/// Emitted when a commitment is accepted.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CommittedEvent {
    /// Hash that was committed.
    #[topic]
    pub hash: BytesN<32>,
    /// Address that committed and may reveal or cancel.
    pub committer: Address,
    /// Ledger sequence at which the commitment expires.
    pub expires_at: u32,
}

/// Emitted when a commitment is matched by a revealed memo.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RevealedEvent {
    /// Hash that the revealed memo matched.
    #[topic]
    pub hash: BytesN<32>,
    /// Address that authorized the reveal.
    pub committer: Address,
}

/// Emitted when a pending commitment is cancelled before it is revealed.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CancelledEvent {
    /// Hash that was cancelled.
    #[topic]
    pub hash: BytesN<32>,
    /// Address that authorized the cancellation.
    pub committer: Address,
}

/// Emitted when anyone clears an expired commitment.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExpiredClearedEvent {
    /// Hash that was cleared after expiry.
    #[topic]
    pub hash: BytesN<32>,
    /// Original committer, kept for auditability.
    pub committer: Address,
}
