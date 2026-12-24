use soroban_sdk::{contracttype, Address, BytesN, Env, Symbol};

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    /// Legacy v1 keys keyed by Symbol invoice id. Retained so v2 keys cannot
    /// collide with the old layout.
    #[allow(dead_code)]
    Issuer(Symbol),
    #[allow(dead_code)]
    Rotated(Symbol),
    /// v2 keys: 32-byte invoice key derived from domain, network id and id.
    IssuerV2(BytesN<32>),
    RotatedV2(BytesN<32>),
}

pub fn get_issuer(env: &Env, invoice_key: &BytesN<32>) -> Option<Address> {
    env.storage()
        .persistent()
        .get(&DataKey::IssuerV2(invoice_key.clone()))
}

pub fn set_issuer(env: &Env, invoice_key: &BytesN<32>, issuer: &Address) {
    env.storage()
        .persistent()
        .set(&DataKey::IssuerV2(invoice_key.clone()), issuer);
}

pub fn is_rotated(env: &Env, invoice_key: &BytesN<32>) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::RotatedV2(invoice_key.clone()))
        .unwrap_or(false)
}

pub fn mark_rotated(env: &Env, invoice_key: &BytesN<32>) {
    env.storage()
        .persistent()
        .set(&DataKey::RotatedV2(invoice_key.clone()), &true);
}
