#![no_std]
#![deny(unsafe_code)]

mod errors;
mod state;

pub use errors::Error;
use soroban_sdk::{contract, contractimpl, Address, BytesN, Env};

/// One-time invoice issuer transfer contract, keyed by 32-byte invoice key.
#[contract]
pub struct IssuerRotation;

#[contractimpl]
impl IssuerRotation {
    /// Set the initial issuer for an invoice exactly once.
    pub fn initialize(env: Env, invoice_key: BytesN<32>, issuer: Address) -> Result<(), Error> {
        issuer.require_auth();
        if state::get_issuer(&env, &invoice_key).is_some() {
            return Err(Error::AlreadyInitialized);
        }
        state::set_issuer(&env, &invoice_key, &issuer);
        Ok(())
    }

    /// Transfer issuer rights to a new address one time only.
    pub fn rotate_issuer(
        env: Env,
        invoice_key: BytesN<32>,
        current: Address,
        new_issuer: Address,
    ) -> Result<(), Error> {
        current.require_auth();
        if state::is_rotated(&env, &invoice_key) {
            return Err(Error::AlreadyRotated);
        }
        let Some(stored_issuer) = state::get_issuer(&env, &invoice_key) else {
            return Err(Error::NotInitialized);
        };
        if stored_issuer != current {
            return Err(Error::NotCurrentIssuer);
        }
        if current == new_issuer {
            return Err(Error::SameIssuer);
        }

        state::set_issuer(&env, &invoice_key, &new_issuer);
        state::mark_rotated(&env, &invoice_key);
        Ok(())
    }

    /// Return the current issuer, or `None` if the invoice is not initialized.
    pub fn issuer(env: Env, invoice_key: BytesN<32>) -> Option<Address> {
        state::get_issuer(&env, &invoice_key)
    }
}
