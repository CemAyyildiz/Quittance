use soroban_sdk::{contracterror, contractevent, contracttype, Address, BytesN, Vec};

/// State of an escrowed invoice.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EscrowState {
    /// Created, not fully funded.
    Open,
    /// Fully funded, not released.
    Funded,
    /// Funds released to the seller.
    Released,
    /// Funds returned to the contributors.
    Refunded,
    /// Cancelled before any funding.
    Cancelled,
}

/// Stored escrow record for one invoice key.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowRecord {
    /// Seller that created the escrow.
    pub seller: Address,
    /// Token contract used for the escrowed payment.
    pub token: Address,
    /// Total amount to be escrowed.
    pub amount: i128,
    /// Ledger timestamp after which funding is closed.
    pub expires_at: u64,
    /// Ledger timestamp after which release is allowed.
    pub release_after: u64,
    /// Amount currently funded.
    pub funded: i128,
    /// Current escrow state.
    pub state: EscrowState,
    /// Optional quorum contract for release and refund.
    pub quorum: Option<Address>,
    /// Contributors that funded the escrow.
    pub contributors: Vec<Address>,
}

/// Storage keys used by the escrow contract.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// Escrow record for an invoice key.
    Invoice(BytesN<32>),
    /// Contribution amount from one payer for an invoice key.
    Contribution(BytesN<32>, Address),
}

/// Errors returned by the escrow contract.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum EscrowError {
    /// An escrow already exists for this invoice key.
    AlreadyExists = 1,
    /// No escrow exists for this invoice key.
    NotFound = 2,
    /// The amount must be strictly positive.
    InvalidAmount = 3,
    /// The expiry must be in the future.
    InvalidExpiry = 4,
    /// The escrow has expired.
    Expired = 5,
    /// Funding would exceed the escrow amount.
    Overfunded = 6,
    /// The escrow is not in the required state.
    InvalidState = 7,
    /// The hold period has not elapsed yet.
    HoldNotElapsed = 8,
    /// The optional quorum contract has not confirmed the action.
    QuorumNotConfirmed = 9,
    /// The escrow has not expired yet.
    NotExpired = 10,
    /// There is no contribution to reclaim.
    NothingToReclaim = 11,
    /// There are no funds to refund.
    NothingFunded = 12,
    /// The address is not a contributor.
    NotContributor = 13,
    /// The caller is not the configured seller.
    Unauthorized = 14,
    /// Checked arithmetic overflowed.
    Overflow = 15,
    /// The escrow already has the maximum number of distinct payers.
    TooManyContributors = 16,
}

/// Emitted when an escrow is created.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowCreatedEvent {
    /// Invoice key of the escrow.
    #[topic]
    pub invoice_key: BytesN<32>,
    /// Seller that created the escrow.
    pub seller: Address,
    /// Token contract used for the payment.
    pub token: Address,
    /// Total amount to be escrowed.
    pub amount: i128,
    /// Ledger timestamp after which funding is closed.
    pub expires_at: u64,
    /// Ledger timestamp after which release is allowed.
    pub release_after: u64,
    /// Optional quorum contract.
    pub quorum: Option<Address>,
}

/// Emitted when a payer funds an escrow.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FundedEvent {
    /// Invoice key of the escrow.
    #[topic]
    pub invoice_key: BytesN<32>,
    /// Payer that funded the escrow.
    #[topic]
    pub payer: Address,
    /// Amount funded in this call.
    pub amount: i128,
    /// Total funded after this call.
    pub funded: i128,
}

/// Emitted when an escrow is released to the seller.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReleasedEvent {
    /// Invoice key of the escrow.
    #[topic]
    pub invoice_key: BytesN<32>,
    /// Seller that received the funds.
    pub seller: Address,
    /// Amount released.
    pub amount: i128,
}

/// Emitted when an escrow is refunded to contributors.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RefundedEvent {
    /// Invoice key of the escrow.
    #[topic]
    pub invoice_key: BytesN<32>,
    /// Seller that initiated the refund.
    pub seller: Address,
    /// Total amount refunded.
    pub amount: i128,
}

/// Emitted when a payer reclaims a contribution.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReclaimedEvent {
    /// Invoice key of the escrow.
    #[topic]
    pub invoice_key: BytesN<32>,
    /// Payer that reclaimed the contribution.
    #[topic]
    pub payer: Address,
    /// Amount reclaimed.
    pub amount: i128,
}

/// Emitted when an unfunded escrow is cancelled.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CancelledEvent {
    /// Invoice key of the escrow.
    #[topic]
    pub invoice_key: BytesN<32>,
    /// Seller that cancelled the escrow.
    pub seller: Address,
}

/// Emitted when the optional quorum contract is changed.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuorumUpdatedEvent {
    /// Invoice key of the escrow.
    #[topic]
    pub invoice_key: BytesN<32>,
    /// New optional quorum contract.
    pub quorum: Option<Address>,
}
