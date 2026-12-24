use soroban_sdk::contracterror;

/// Errors returned by the confirmation quorum contract.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The quorum was already configured.
    AlreadyInitialized = 1,
    /// The quorum was not configured yet.
    NotInitialized = 2,
    /// The observer set was empty; a quorum needs at least one observer.
    EmptyObserverSet = 3,
    /// The observer set exceeded the maximum supported size.
    TooManyObservers = 4,
    /// The observer set contained the same address more than once.
    DuplicateObserver = 5,
    /// The caller is not part of the configured observer set.
    NotObserver = 6,
    /// The observer already confirmed this action and the confirmation is active.
    AlreadyConfirmed = 7,
    /// The threshold must be at least one.
    InvalidThreshold = 8,
    /// The threshold cannot exceed the number of configured observers.
    ThresholdExceedsObservers = 9,
    /// The observer to remove is not in the current observer set.
    ObserverNotFound = 10,
    /// The observer has no active confirmation for this action.
    NotConfirmed = 11,
    /// The caller is not allowed to perform this configuration change.
    Unauthorized = 12,
    /// There is no pending administrator transfer.
    NoPendingAdmin = 13,
    /// The confirmation validity period must be positive.
    InvalidValidityPeriod = 14,
    /// The action amount must be strictly positive.
    InvalidAmount = 15,
}
