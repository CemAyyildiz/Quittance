use soroban_sdk::{contracttype, Address};

/// Storage keys used by the suspension registry.
///
/// Admin state is stored by `admin_control` under namespaced instance keys.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// Suspension flag for one seller.
    Seller(Address),
}
