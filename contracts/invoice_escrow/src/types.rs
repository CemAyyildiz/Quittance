use quittance_dispute_types::DisputeOutcome;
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
    /// Dispute contract address configured at escrow deployment.
    DisputeContract,
    /// Whether deferred split refunds may be claimed for an invoice key.
    Claimable(BytesN<32>),
}

/// Errors returned by the escrow contract.
///
/// Numeric values reuse the shared `contracts/error_codes` ranges and codes:
/// general (`1-99`), invoice (`100-199`), payment (`200-299`), and
/// amount/scale (`400-499`). Unassigned values in those ranges are reserved
/// for this contract's escrow-specific conditions.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum EscrowError {
    /// The caller does not have permission for this operation.
    Unauthorized = 2,
    /// No escrow exists for this invoice key.
    NotFound = 4,
    /// An escrow already exists for this invoice key.
    AlreadyExists = 5,
    /// The escrow has expired.
    Expired = 102,
    /// The expiry must be strictly in the future.
    InvalidExpiry = 104,
    /// The escrow is not in the required state.
    InvalidState = 105,
    /// The hold period has not elapsed yet.
    HoldNotElapsed = 106,
    /// The escrow has not expired yet.
    NotExpired = 107,
    /// There is no contribution to reclaim.
    NothingToReclaim = 108,
    /// There are no funds to refund.
    NothingFunded = 109,
    /// The address is not a contributor.
    NotContributor = 110,
    /// The escrow already has the maximum number of distinct payers.
    TooManyContributors = 111,
    /// The dispute contract reports the invoice is not finalizable.
    DisputeNotFinalizable = 112,
    /// No dispute contract address is configured for this escrow.
    DisputeNotConfigured = 113,
    /// The dispute outcome argument is invalid.
    InvalidOutcome = 114,
    /// Funding would exceed the escrow amount.
    Overfunded = 200,
    /// The optional quorum contract has not confirmed the action.
    QuorumNotConfirmed = 205,
    /// The amount must be strictly positive.
    InvalidAmount = 400,
    /// Checked arithmetic overflowed.
    Overflow = 401,
}

impl EscrowError {
    /// Return a static English message describing the error.
    pub fn message(&self) -> &'static str {
        match self {
            EscrowError::Unauthorized => "The caller does not have permission for this operation.",
            EscrowError::NotFound => "No escrow exists for this invoice key.",
            EscrowError::AlreadyExists => "An escrow already exists for this invoice key.",
            EscrowError::Expired => "The escrow has expired.",
            EscrowError::InvalidExpiry => "The expiry must be strictly in the future.",
            EscrowError::InvalidState => "The escrow is not in the required state.",
            EscrowError::HoldNotElapsed => "The hold period has not elapsed yet.",
            EscrowError::NotExpired => "The escrow has not expired yet.",
            EscrowError::NothingToReclaim => "There is no contribution to reclaim.",
            EscrowError::NothingFunded => "There are no funds to refund.",
            EscrowError::NotContributor => "The address is not a contributor.",
            EscrowError::TooManyContributors => {
                "The escrow already has the maximum number of distinct payers."
            }
            EscrowError::DisputeNotFinalizable => {
                "The dispute contract reports the invoice is not finalizable."
            }
            EscrowError::DisputeNotConfigured => {
                "No dispute contract address is configured for this escrow."
            }
            EscrowError::InvalidOutcome => "The dispute outcome argument is invalid.",
            EscrowError::Overfunded => "Funding would exceed the escrow amount.",
            EscrowError::QuorumNotConfirmed => {
                "The optional quorum contract has not confirmed the action."
            }
            EscrowError::InvalidAmount => "The amount must be strictly positive.",
            EscrowError::Overflow => "Checked arithmetic overflowed.",
        }
    }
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

/// Emitted when a payer claims a deferred refund contribution.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RefundClaimedEvent {
    /// Invoice key of the escrow.
    #[topic]
    pub invoice_key: BytesN<32>,
    /// Payer that claimed the refund.
    #[topic]
    pub payer: Address,
    /// Amount claimed.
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

/// Emitted when the escrow executes a resolved dispute outcome.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeSettledEvent {
    /// Invoice key of the escrow.
    #[topic]
    pub invoice_key: BytesN<32>,
    /// Outcome executed in the escrow.
    pub outcome: DisputeOutcome,
    /// Amount transferred to the seller.
    pub seller_amount: i128,
    /// Amount transferred to the payers.
    pub payer_amount: i128,
}
