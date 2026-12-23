use invoice_key::{InvoiceKey, TESTNET_PASSPHRASE};
use soroban_sdk::{testutils::Address as _, Address, BytesN, Env};

/// Helper to generate a new address for testing.
pub fn address(env: &Env) -> Address {
    Address::generate(env)
}

/// Helper to build a 32-byte invoice key from an invoice id.
pub fn invoice_id(env: &Env, id: &str) -> BytesN<32> {
    let key = InvoiceKey::derive(TESTNET_PASSPHRASE, id);
    BytesN::from_array(env, key.as_bytes())
}

mod edge_boundary;
mod failure_cases;
mod happy_path;
mod invoice_isolation;
mod storage_tests;
