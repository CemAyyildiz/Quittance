use soroban_sdk::{contracterror, contractevent, contracttype, Address, BytesN, Symbol};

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
}
