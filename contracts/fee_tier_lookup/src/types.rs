//! Type definitions for the `fee-tier-lookup` crate.

use soroban_sdk::{contracterror, contracttype};

/// A single fee bracket.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Tier {
    /// Inclusive upper bound of this bracket, in amount units.
    pub upto_amount: i128,
    /// Fee applied to amounts that fall inside this bracket, in basis points.
    pub bps: u32,
}

/// Storage keys for the contract's instance state.
///
/// Admin state is stored by `admin_control` under namespaced instance keys.
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    /// The ordered list of fee brackets.
    Tiers,
}

/// Error codes returned by the contract entry points.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum TierError {
    /// `set_tier`/`set_tiers` was called by an address that is not the admin.
    NotAuthorised = 1,
    /// A basis-point value is outside the meaningful `0..=10_000` range.
    InvalidBps = 2,
    /// A tier bound was not strictly greater than the previous bound, or was
    /// not positive.
    InvalidBound = 3,
    /// `fee_bps_for` was called before any tier had been configured.
    NoTiersConfigured = 4,
    /// The admin renounced; tier configuration is permanently disabled.
    AdminRenounced = 5,
}

impl TierError {
    /// Return a stable English message describing the error.
    pub fn message(&self) -> &'static str {
        match self {
            TierError::NotAuthorised => "Caller is not the fee admin.",
            TierError::InvalidBps => "Basis points must be between 0 and 10000.",
            TierError::InvalidBound => "Tier bounds must be positive and strictly increasing.",
            TierError::NoTiersConfigured => "No fee tiers have been configured.",
            TierError::AdminRenounced => "Admin renounced; tier configuration is disabled.",
        }
    }
}

/// The maximum meaningful basis-points value (100%).
pub const MAX_BPS: u32 = 10_000;
