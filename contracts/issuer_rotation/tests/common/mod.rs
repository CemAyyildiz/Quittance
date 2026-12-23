use invoice_key::{InvoiceKey, TESTNET_PASSPHRASE};
use soroban_sdk::{BytesN, Env};

pub fn invoice_key(env: &Env, id: &str) -> BytesN<32> {
    let key = InvoiceKey::derive(TESTNET_PASSPHRASE, id);
    BytesN::from_array(env, key.as_bytes())
}
