use soroban_sdk::{contracterror, contractevent, contracttype, Address, BytesN, Symbol};

pub use quittance_dispute_types::DisputeOutcome;

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Resolver,
    PendingResolver,
    /// Legacy v1 key: Symbol invoice id. Retained so v2 keys cannot collide
    /// with entries written under the old layout.
    #[allow(dead_code)]
    Payment(Symbol),
    /// v2 key: 32-byte invoice key derived from domain, network id and id.
    PaymentV2(BytesN<32>),
    /// The one escrow contract allowed to register invoices.
    Escrow,
}

/// Dispute state for one invoice registered by its escrow contract.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeRecord {
    /// Escrow contract that registered the invoice and holds the funds.
    pub escrow: Address,
    /// Ledger timestamp at registration (full funding).
    pub paid_at: u64,
    /// Length of the dispute window, in seconds.
    pub window_secs: u64,
    /// Whether a contributor has flagged a dispute.
    pub disputed: bool,
    /// Ledger timestamp when the dispute was flagged (0 when not flagged).
    pub flagged_at: u64,
    /// Whether the resolver has settled the dispute.
    pub resolved: bool,
    /// Evidence commitment supplied by the flagging contributor.
    pub evidence_hash: Option<BytesN<32>>,
    /// Outcome executed by the resolver (meaningful once `resolved` is true).
    pub outcome: DisputeOutcome,
}

/// Compatibility alias for the old record name.
pub type Payment = DisputeRecord;

/// Emitted when an escrow registers a fully funded invoice.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceRegisteredEvent {
    #[topic]
    pub invoice_key: BytesN<32>,
    pub escrow: Address,
    pub paid_at: u64,
    pub window_secs: u64,
}

/// Emitted once, when the resolver binds the escrow contract.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowBoundEvent {
    pub escrow: Address,
}

/// Emitted when a contributor flags a dispute.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeFlaggedEvent {
    #[topic]
    pub invoice_key: BytesN<32>,
    #[topic]
    pub payer: Address,
    pub evidence_hash: BytesN<32>,
    pub flagged_at: u64,
}

/// Emitted when the resolver settles a dispute.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeResolvedEvent {
    #[topic]
    pub invoice_key: BytesN<32>,
    #[topic]
    pub resolver: Address,
    pub outcome: DisputeOutcome,
}

/// Emitted when the resolver proposes a replacement resolver.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResolverProposedEvent {
    #[topic]
    pub current_resolver: Address,
    pub pending_resolver: Address,
}

/// Emitted when a proposed resolver accepts the role.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResolverUpdatedEvent {
    #[topic]
    pub old_resolver: Address,
    #[topic]
    pub new_resolver: Address,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    AlreadyRecorded = 1,
    PaymentNotFound = 2,
    WrongPayer = 3,
    FuturePayment = 4,
    InvalidWindow = 5,
    WindowClosed = 6,
    AlreadyDisputed = 7,
    NotDisputed = 8,
    AlreadyResolved = 9,
    InvalidOutcome = 10,
    NoPendingResolver = 11,
    NotContributor = 12,
    ResolverMismatch = 13,
    /// An escrow contract is already bound; the binding cannot change.
    EscrowAlreadySet = 14,
    /// No escrow contract has been bound yet.
    EscrowNotConfigured = 15,
    /// The caller is not the bound escrow contract.
    UnknownEscrow = 16,
}
