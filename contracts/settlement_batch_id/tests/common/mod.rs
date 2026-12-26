//! Shared test setup for `settlement-batch-id`.

use invoice_key::{InvoiceKey, TESTNET_PASSPHRASE};
use settlement_batch_id::{SettlementBatchId, SettlementBatchIdClient};
use soroban_sdk::{BytesN, Env};

/// Register the contract and return the environment plus a typed client.
#[allow(dead_code)]
pub fn setup() -> (Env, SettlementBatchIdClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(SettlementBatchId, ());
    let client = SettlementBatchIdClient::new(&env, &contract_id);
    (env, client)
}

/// Derive a 32-byte invoice key for an invoice id.
pub fn invoice_key(env: &Env, id: &str) -> BytesN<32> {
    let key = InvoiceKey::derive(TESTNET_PASSPHRASE, id);
    BytesN::from_array(env, key.as_bytes())
}
