//! Domain-separated SHA-256 receipt hash and on-chain anchor for Quittance
//! payment proofs on Stellar.
//!
//! See `README.md` for the byte-level encoding specification. The hashing
//! side ([`compute`], [`ReceiptFields`]) is pure Rust; both this crate (via the
//! `sha2` crate) and Soroban (via `env.crypto().sha256`) implement FIPS 180-4
//! SHA-256, so the same fields produce the same digest on and off chain.
//!
//! The write side is the [`QuittanceAnchor`] Soroban contract: a wallet calls
//! its `anchor` entry point to persist the invoice id and canonical digest.
//! Each record is its own persistent ledger entry keyed by
//! `(seller, invoice_id)` ([`DataKey::Anchor`]), so sellers cannot block each
//! other and the contract instance does not grow with use. It is not wired
//! into the Next.js or Express MVP demos.

#![no_std]
#![deny(missing_docs)]

extern crate alloc;

#[cfg(test)]
extern crate std;

// The Soroban contract macros generate undocumented client/helper items, so the
// crate-level `missing_docs` guard is lifted for this module only.
#[allow(missing_docs)]
mod anchor;
mod domain;
mod encoding;
mod hash;
/// Domain-separated Merkle tree helpers used by batch anchoring.
pub mod merkle;
mod receipt;

pub use crate::anchor::{
    AnchorError, AnchoredEvent, BatchAnchor, ContractConfig, ContractVersion, DataKey,
    LegacyDataKey, MigrationEntry, MigrationStatus, QuittanceAnchor, QuittanceAnchorClient,
    ReceiptAnchor, ReceiptProofFields, ANCHORED_EVENT, CODE_VERSION, DIGEST_LEN, MAX_BATCH_LEAVES,
    MAX_FIELD_LEN, MAX_INVOICE_ID_LEN, MAX_MIGRATION_BATCH, MAX_MIGRATION_ENTRIES, MAX_PROOF_LEN,
    SCHEMA_VERSION_CURRENT, SCHEMA_VERSION_LEGACY, SCHEMA_VERSION_MIGRATING, TTL_EXTEND_TO,
    TTL_THRESHOLD,
};
pub use crate::domain::{DomainSeparator, RECEIPT_DIGEST_SCHEME};
pub use crate::hash::{compute, compute_hex, ReceiptHash};
pub use crate::receipt::{Asset, BuildError, ReceiptFields, ReceiptFieldsBuilder};
