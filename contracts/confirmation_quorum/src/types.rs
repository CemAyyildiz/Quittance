use soroban_sdk::{contractevent, contracttype, Address, BytesN, Vec};

/// Maximum number of observers (M) a single quorum may be configured with.
///
/// The bound keeps the observer membership check cheap on-chain and keeps a
/// single storage entry within the Soroban ledger entry size limits.
pub const MAX_OBSERVERS: u32 = 64;

/// Default number of ledgers a confirmation remains valid for.
///
/// One day at the Stellar target of five seconds per ledger. The administrator
/// can change the validity period with `set_validity_period`.
pub const DEFAULT_VALIDITY_LEDGERS: u32 = 17_280;

/// The kind of escrow action a confirmation authorizes.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ActionKind {
    /// Release the escrowed funds to the seller.
    Release,
    /// Refund the escrowed funds to the contributors.
    Refund,
}

impl ActionKind {
    /// Stable byte used in the action reference preimage.
    pub fn code(self) -> u8 {
        match self {
            ActionKind::Release => 0,
            ActionKind::Refund => 1,
        }
    }
}

/// Descriptor of the action a confirmation is bound to.
///
/// The contract hashes the escrow address, invoice key, action kind and amount
/// into a 32-byte reference. A confirmation for one descriptor cannot be reused
/// for another escrow contract, action, amount or invoice.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActionDescriptor {
    /// Escrow contract that will execute the action.
    pub escrow: Address,
    /// Fixed-width 32-byte key of the invoice.
    pub invoice_key: BytesN<32>,
    /// The action kind (Release or Refund).
    pub action: ActionKind,
    /// The amount the action applies to.
    pub amount: i128,
}

/// Stored confirmation record.
///
/// `ledger` is the ledger sequence at which the observer confirmed the action.
/// `epoch` identifies the observer generation at that time; removing an
/// observer bumps the generation so old confirmations stay invalid even if
/// the observer is added again later.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfirmationRecord {
    /// Ledger sequence at which the confirmation was given.
    pub ledger: u32,
    /// Observer epoch at the time of confirmation.
    pub epoch: u32,
}

/// Storage keys used by the confirmation quorum contract.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// Address allowed to configure the quorum.
    Admin,
    /// Address that may accept the pending administrator transfer.
    PendingAdmin,
    /// Marker set once the quorum has been configured.
    Initialized,
    /// The configured observer set (M observers).
    Observers,
    /// The stored quorum threshold (N).
    Threshold,
    /// Confirmation validity period in ledgers.
    ValidityPeriod,
    /// Current generation of an observer; bumped when an observer is removed.
    ObserverEpoch(Address),
    /// Per-reference, per-observer confirmation record.
    Confirmation(BytesN<32>, Address),
}

/// Emitted once when the quorum contract is configured.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InitializedEvent {
    /// Administrator of the quorum.
    #[topic]
    pub admin: Address,
    /// Initial observer set.
    pub observers: Vec<Address>,
    /// Initial stored threshold.
    pub threshold: u32,
    /// Initial confirmation validity period in ledgers.
    pub validity_period: u32,
}

/// Emitted when an observer is added.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ObserverAddedEvent {
    /// Administrator that added the observer.
    #[topic]
    pub admin: Address,
    /// Added observer.
    #[topic]
    pub observer: Address,
}

/// Emitted when an observer is removed.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ObserverRemovedEvent {
    /// Administrator that removed the observer.
    #[topic]
    pub admin: Address,
    /// Removed observer.
    #[topic]
    pub observer: Address,
}

/// Emitted when the stored threshold changes.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ThresholdUpdatedEvent {
    /// Administrator that changed the threshold.
    #[topic]
    pub admin: Address,
    /// New stored threshold.
    pub threshold: u32,
}

/// Emitted when the confirmation validity period changes.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ValidityPeriodUpdatedEvent {
    /// Administrator that changed the validity period.
    #[topic]
    pub admin: Address,
    /// New validity period in ledgers.
    pub validity_period: u32,
}

/// Emitted when an observer confirms an action.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfirmedEvent {
    /// Observer that confirmed the action.
    #[topic]
    pub observer: Address,
    /// Hash of the action descriptor.
    #[topic]
    pub reference: BytesN<32>,
    /// Full action descriptor.
    pub action: ActionDescriptor,
    /// Ledger at which the confirmation was given.
    pub ledger: u32,
}

/// Emitted when an observer revokes an action confirmation.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RevokedEvent {
    /// Observer that revoked the confirmation.
    #[topic]
    pub observer: Address,
    /// Hash of the action descriptor.
    #[topic]
    pub reference: BytesN<32>,
    /// Full action descriptor.
    pub action: ActionDescriptor,
}

/// Emitted when an administrator transfer is proposed.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminTransferProposedEvent {
    /// Current administrator.
    #[topic]
    pub admin: Address,
    /// Proposed next administrator.
    #[topic]
    pub pending_admin: Address,
}

/// Emitted when a pending administrator accepts the transfer.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminTransferredEvent {
    /// Previous administrator.
    #[topic]
    pub old_admin: Address,
    /// New administrator.
    #[topic]
    pub new_admin: Address,
}
