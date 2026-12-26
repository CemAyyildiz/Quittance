//! `settlement-batch-id` — seller-scoped Soroban settlement batches.
//!
//! Each batch groups shared 32-byte invoice keys under an authorized seller.
//! Batch ids include the seller and sorted raw invoice keys, so identical
//! invoice sets from different sellers receive distinct ids. Each batch is
//! persisted under its own key and its TTL is extended on access.
//!
//! `start_batch(seller, invoice_keys, max_size)` requires seller authorization.
//! The batch must be non-empty, contain no duplicate keys, and not exceed
//! [`MAX_BATCH_SIZE`]. Repeating a batch returns its existing deterministic id.
//!
//! The invoice keys are derived using the shared `contracts/invoice_key` crate.
//! See the README for storage migration details and the public API.
//!
//! # License
//!
//! MIT — see `LICENSE` at the repository root.

#![no_std]
#![deny(unsafe_code)]

extern crate alloc;

mod batch;
mod storage;
mod types;

pub use crate::batch::{derive_batch_id, has_duplicates, id_preimage, sorted, validate};
pub use crate::storage::{TTL_LEDGERS, TTL_THRESHOLD};
pub use crate::types::{Batch, BatchError, DataKey, BATCH_ID_HEX_LEN, MAX_BATCH_SIZE};

use soroban_sdk::{contract, contractimpl, Address, BytesN, Env, Symbol, Vec};

/// Settlement batch grouping.
#[contract]
pub struct SettlementBatchId;

#[contractimpl]
impl SettlementBatchId {
    /// Group `invoice_ids` into a seller-scoped settlement batch.
    ///
    /// The batch id includes the seller and is derived from the 32-byte
    /// invoice keys, so identical invoice sets from different sellers do not
    /// share an id. Requires `seller` authorization.
    ///
    /// Fails with [`BatchError::InvalidMaxSize`] when `max_size` is zero,
    /// [`BatchError::MaxSizeTooLarge`] when it exceeds
    /// [`MAX_BATCH_SIZE`], [`BatchError::EmptyBatch`] when no invoice is
    /// supplied, [`BatchError::BatchTooLarge`] when more invoices than
    /// `max_size` are supplied, and [`BatchError::DuplicateInvoice`] when an
    /// invoice key appears twice.
    pub fn start_batch(
        env: Env,
        seller: Address,
        invoice_ids: Vec<BytesN<32>>,
        max_size: u32,
    ) -> Result<Symbol, BatchError> {
        seller.require_auth();
        let invoices: alloc::vec::Vec<BytesN<32>> = invoice_ids.iter().collect();
        validate(&invoices, max_size)?;

        let batch_id = batch::derive_batch_id(&env, &seller, &invoices);

        if storage::batch(&env, &seller, &batch_id).is_none() {
            let batch = Batch {
                seller: seller.clone(),
                invoices: invoice_ids.clone(),
                max_size,
            };
            storage::set_batch(&env, &seller, &batch_id, &batch);
            storage::increment_batch_count(&env);
        }

        Ok(batch_id)
    }

    /// Return the invoice keys grouped under `(seller, batch_id)`.
    ///
    /// An unknown batch yields an empty vector; a batch always holds at least
    /// one invoice, so an empty result means "no such batch".
    pub fn batch_invoices(env: Env, seller: Address, batch_id: Symbol) -> Vec<BytesN<32>> {
        storage::batch(&env, &seller, &batch_id)
            .map(|batch| batch.invoices)
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Return the number of invoices grouped under `(seller, batch_id)`.
    pub fn batch_size(env: Env, seller: Address, batch_id: Symbol) -> u32 {
        storage::batch(&env, &seller, &batch_id)
            .map(|batch| batch.invoices.len())
            .unwrap_or(0)
    }

    /// Return whether `invoice_key` is grouped under `(seller, batch_id)`.
    pub fn is_in_batch(
        env: Env,
        seller: Address,
        batch_id: Symbol,
        invoice_key: BytesN<32>,
    ) -> bool {
        match storage::batch(&env, &seller, &batch_id) {
            Some(batch) => batch.invoices.iter().any(|invoice| invoice == invoice_key),
            None => false,
        }
    }

    /// Return the seller recorded for `(seller, batch_id)`, if any.
    pub fn batch_seller(env: Env, seller: Address, batch_id: Symbol) -> Option<Address> {
        storage::batch(&env, &seller, &batch_id).map(|batch| batch.seller)
    }

    /// Return how many distinct batches have been started.
    pub fn total_batches(env: Env) -> u32 {
        storage::batch_count(&env)
    }
}
