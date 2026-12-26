use invoice_key::{InvoiceKey, TESTNET_PASSPHRASE};
use soroban_sdk::{BytesN, Env};

/// Build a 32-byte invoice key for an invoice id using the shared derivation.
pub fn invoice_key(env: &Env, id: &str) -> BytesN<32> {
    let key = InvoiceKey::derive(TESTNET_PASSPHRASE, id);
    BytesN::from_array(env, key.as_bytes())
}

mod admin_transfer;
mod audit_trail;
mod boundaries;
mod errors;
mod happy_path;
