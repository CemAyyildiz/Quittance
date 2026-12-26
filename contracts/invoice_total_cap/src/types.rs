//! Storage keys, errors, and events for `invoice-total-cap`.

use soroban_sdk::{contracterror, contractevent, contracttype, Address};

/// Keys used by the contract's instance and persistent storage.
///
/// Admin state is stored by `admin_control` under namespaced instance keys.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// Current per-seller invoice total cap, in the smallest unit of the
    /// invoice asset.
    Cap,
    /// Running total invoiced for a single seller.
    SellerTotal(Address),
}

/// Errors returned by [`crate::InvoiceTotalCap`].
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum CapError {
    /// A method that needs configuration was called before `initialize`.
    NotInitialized = 1,
    /// `initialize` was called on an already-configured contract.
    AlreadyInitialized = 2,
    /// The supplied cap was negative. Caps are amounts and must be `>= 0`.
    InvalidCap = 3,
    /// The invoice amount was zero or negative.
    InvalidAmount = 4,
    /// Recording the invoice would push the seller's total above the cap.
    CapExceeded = 5,
    /// Adding the amount to the running total overflowed `i128`.
    Overflow = 6,
    /// The caller is not the configured admin.
    Unauthorized = 7,
    /// The admin renounced; privileged operations are permanently disabled.
    AdminRenounced = 8,
}

/// Emitted once, when the contract is initialized.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InitializedEvent {
    /// Address that may change the cap.
    #[topic]
    pub admin: Address,
    /// Cap that was installed.
    pub cap: i128,
}

/// Emitted whenever the admin changes the cap.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CapUpdatedEvent {
    /// Address that performed the update.
    #[topic]
    pub admin: Address,
    /// Cap that is now in force.
    pub cap: i128,
}

/// Emitted for every accepted invoice.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceRecordedEvent {
    /// Seller whose running total changed.
    #[topic]
    pub seller: Address,
    /// Amount of the invoice that was recorded.
    pub amount: i128,
    /// The seller's running total after the invoice.
    pub new_total: i128,
}
