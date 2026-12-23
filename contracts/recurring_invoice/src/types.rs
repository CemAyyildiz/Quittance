//! Types for the recurring invoice contract.

use soroban_sdk::{contracterror, contracttype, Address};

/// Lifecycle status of a subscription.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum SubscriptionStatus {
    /// Created by the seller, waiting for the payer to accept.
    Pending = 0,
    /// Accepted by the payer; charges are allowed while active.
    Active = 1,
    /// Cancelled by the payer or the seller; no more charges are allowed.
    Cancelled = 2,
}

/// Persistent subscription record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Subscription {
    pub id: u64,
    pub seller: Address,
    pub payer: Address,
    pub token: Address,
    /// Amount in token base units pulled per period.
    pub amount: i128,
    /// Period length in seconds.
    pub interval_secs: u64,
    /// Timestamp of the first due period.
    pub first_due: u64,
    /// Maximum number of successful charges over the subscription lifetime.
    pub max_charges: u32,
    /// Maximum number of missed periods a charge call may catch up.
    pub catch_up_limit: u32,
    /// Number of successful charges made so far.
    pub charges_made: u32,
    /// Index of the next period that may be charged.
    pub next_period: u32,
    pub status: SubscriptionStatus,
}

/// Storage keys.
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Subscription(u64),
    NextId,
}

/// Contract error codes with stable discriminants.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum ContractError {
    InvalidAmount = 1,
    InvalidInterval = 2,
    InvalidMaxCharges = 3,
    InvalidCatchUpLimit = 4,
    NotFound = 5,
    NotPending = 6,
    NotActive = 7,
    Unauthorized = 8,
    AllowanceTooLow = 9,
    NothingDue = 10,
    MaxChargesReached = 11,
    ScheduleOverflow = 12,
    PayerMismatch = 13,
    InvalidFirstDue = 14,
    InsufficientBalance = 15,
    TransferFailed = 16,
}

impl ContractError {
    /// Stable English message for this error.
    pub fn message(self) -> &'static str {
        match self {
            ContractError::InvalidAmount => "Amount must be greater than zero.",
            ContractError::InvalidInterval => "Interval must be greater than zero.",
            ContractError::InvalidMaxCharges => "Maximum charges must be greater than zero.",
            ContractError::InvalidCatchUpLimit => "Catch-up limit must be greater than zero.",
            ContractError::NotFound => "Subscription not found.",
            ContractError::NotPending => "Subscription is not pending.",
            ContractError::NotActive => "Subscription is not active.",
            ContractError::Unauthorized => "Only the payer or the seller can cancel.",
            ContractError::AllowanceTooLow => "Token allowance is lower than the period amount.",
            ContractError::NothingDue => "No period is due.",
            ContractError::MaxChargesReached => "Maximum number of charges reached.",
            ContractError::ScheduleOverflow => "Schedule timestamp overflow.",
            ContractError::PayerMismatch => "Payer does not match the subscription.",
            ContractError::InvalidFirstDue => "First due time must not be in the past.",
            ContractError::InsufficientBalance => "Payer balance is below the period amount.",
            ContractError::TransferFailed => "Token transfer failed.",
        }
    }
}

impl core::fmt::Display for ContractError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(self.message())
    }
}
