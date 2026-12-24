use soroban_sdk::{contracttype, BytesN, Symbol};

/// Storage keys for the contract.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// Legacy v1 key: Symbol invoice id. Retained so v2 keys cannot collide
    /// with the old layout.
    #[allow(dead_code)]
    Allowlist(Symbol),
    /// v2 key: 32-byte invoice key derived from domain, network id and id.
    AllowlistV2(BytesN<32>),
}
