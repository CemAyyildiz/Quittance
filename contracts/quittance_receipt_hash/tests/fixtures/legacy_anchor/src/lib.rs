//! Previous anchor layout, compiled to Wasm by `tests/upgrade.rs`.
//!
//! This fixture represents a deployment that already has the administrator and
//! upgrade controls but still keeps anchors in instance storage under
//! `DataKey::Anchor(String)`, with no seller recorded. The current contract
//! migrates those entries to the seller-scoped persistent layout.
//!
//! It is source only: no `.wasm` binary is committed.

#![no_std]

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, Bytes, BytesN, Env, String, Symbol,
};

const ADMIN: Symbol = symbol_short!("ADMIN");

/// Previous storage key: invoice id only, instance storage.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DataKey {
    Anchor(String),
}

/// Previous anchor record: invoice id plus digest, no seller.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReceiptAnchor {
    pub invoice_id: String,
    pub digest: BytesN<32>,
}

#[contract]
pub struct LegacyAnchor;

#[contractimpl]
impl LegacyAnchor {
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&ADMIN, &admin);
    }

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&ADMIN).unwrap()
    }

    pub fn anchor(env: Env, seller: Address, invoice_id: String, digest: Bytes) {
        seller.require_auth();
        let key = DataKey::Anchor(invoice_id.clone());
        if env.storage().instance().has(&key) {
            panic!("already anchored");
        }
        let mut raw = [0u8; 32];
        digest.copy_into_slice(&mut raw);
        env.storage().instance().set(
            &key,
            &ReceiptAnchor {
                invoice_id,
                digest: BytesN::from_array(&env, &raw),
            },
        );
    }

    pub fn get_anchor(env: Env, invoice_id: String) -> Option<ReceiptAnchor> {
        env.storage().instance().get(&DataKey::Anchor(invoice_id))
    }

    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        let admin: Address = env.storage().instance().get(&ADMIN).unwrap();
        admin.require_auth();
        env.deployer().update_current_contract_wasm(new_wasm_hash);
    }
}
