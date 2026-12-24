use soroban_sdk::{Address, BytesN, Env, Vec};

use crate::types::DataKey;

/// Stores the allowlist for a given invoice key.
pub(crate) fn set_allowlist(env: &Env, invoice_key: &BytesN<32>, payers: &Vec<Address>) {
    if payers.is_empty() {
        // Empty vector means clear the allowlist
        env.storage()
            .persistent()
            .remove(&DataKey::AllowlistV2(invoice_key.clone()));
    } else {
        env.storage()
            .persistent()
            .set(&DataKey::AllowlistV2(invoice_key.clone()), payers);
    }
}

/// Retrieves the allowlist for a given invoice key, if it exists.
pub(crate) fn get_allowlist(env: &Env, invoice_key: &BytesN<32>) -> Option<Vec<Address>> {
    env.storage()
        .persistent()
        .get(&DataKey::AllowlistV2(invoice_key.clone()))
}
