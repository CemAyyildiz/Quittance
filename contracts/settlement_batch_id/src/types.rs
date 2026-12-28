//! Type definitions for the `settlement-batch-id` crate.
//!
//! Batches are seller-scoped and contain the shared 32-byte invoice keys.

use soroban_sdk::{contracterror, contracttype, Address, BytesN, Symbol};

/// Storage keys for the contract's persistent state.
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    /// Legacy v1 batch keyed by batch id, storing Symbol invoice ids.
    #[allow(dead_code)]
    Batch(Symbol),
    /// Legacy v1 batch counter.
    #[allow(dead_code)]
    BatchCount,
    /// v2 batch keyed by batch id, storing 32-byte invoice keys.
    BatchV2(Symbol),
    /// v2 batch counter.
    BatchCountV2,
    /// v3 batch keyed by seller and batch id.
    BatchV3(Address, Symbol),
    /// v3 batch counter.
    BatchCountV3,
}

/// A seller-scoped settlement batch.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Batch {
    /// Seller that started this batch.
    pub seller: Address,
    /// The 32-byte invoice keys grouped under this batch.
    pub invoices: soroban_sdk::Vec<BytesN<32>>,
    /// The maximum number of invoices this batch may hold.
    pub max_size: u32,
}

/// Error codes returned by the contract entry points.
///
/// Each variant carries a stable `#[repr(u32)]` discriminant so off-chain
/// tooling can match on the numeric code without depending on the Rust
/// identifier.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum BatchError {
    /// A batch must group at least one invoice.
    EmptyBatch = 1,
    /// The maximum batch size must be at least one.
    InvalidMaxSize = 2,
    /// The maximum batch size exceeds the crate's hard limit.
    MaxSizeTooLarge = 3,
    /// More invoices were supplied than the batch size allows.
    BatchTooLarge = 4,
    /// The same invoice key appeared twice in one batch.
    DuplicateInvoice = 5,
    /// An invoice id must be 1–32 ASCII letters, digits, or underscores.
    InvalidInvoiceId = 6,
}

impl BatchError {
    /// Return a stable English message describing the error.
    pub fn message(&self) -> &'static str {
        match self {
            BatchError::EmptyBatch => "A settlement batch must contain at least one invoice.",
            BatchError::InvalidMaxSize => "Maximum batch size must be at least one.",
            BatchError::MaxSizeTooLarge => "Maximum batch size exceeds the supported limit.",
            BatchError::BatchTooLarge => "Batch contains more invoices than its maximum size.",
            BatchError::DuplicateInvoice => "The same invoice id cannot appear twice in one batch.",
            BatchError::InvalidInvoiceId => {
                "Invoice ids must be 1-32 ASCII letters, digits, or underscores."
            }
        }
    }
}

/// The largest batch size the crate supports.
///
/// Soroban vectors are bounded on-chain, so a batch is capped rather than
/// accepting an arbitrary number of invoice keys.
pub const MAX_BATCH_SIZE: u32 = 10;

/// The number of hex characters of the digest kept in a batch id.
pub const BATCH_ID_HEX_LEN: usize = 16;
