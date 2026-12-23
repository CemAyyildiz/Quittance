//! Pure batch logic: validation, ordering, and deterministic batch-id
//! derivation.
//!
//! Invoice ids are supplied as 32-byte keys (see `contracts/invoice_key`).

use crate::types::{BatchError, BATCH_ID_HEX_LEN, MAX_BATCH_SIZE};
use alloc::{string::String, vec::Vec};
use soroban_sdk::{Bytes, BytesN, Env, Symbol};

/// The separator placed between invoice keys before hashing.
const SEPARATOR: u8 = b'|';

/// The prefix every batch id carries.
const BATCH_ID_PREFIX: &str = "B";

/// Validate a batch definition.
///
/// The rules, in the order they are checked:
///
/// 1. `max_size` must be at least one and at most [`MAX_BATCH_SIZE`].
/// 2. The batch must contain at least one invoice.
/// 3. The batch must not contain more invoices than `max_size`.
/// 4. An invoice key may appear only once.
pub fn validate(invoices: &[BytesN<32>], max_size: u32) -> Result<(), BatchError> {
    if max_size == 0 {
        return Err(BatchError::InvalidMaxSize);
    }
    if max_size > MAX_BATCH_SIZE {
        return Err(BatchError::MaxSizeTooLarge);
    }
    if invoices.is_empty() {
        return Err(BatchError::EmptyBatch);
    }
    if invoices.len() > max_size as usize {
        return Err(BatchError::BatchTooLarge);
    }
    if invoices.iter().any(|invoice| {
        let bytes = invoice.to_bytes();
        bytes.is_empty()
            || bytes.len() > 32
            || !bytes
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    }) {
        return Err(BatchError::InvalidInvoiceId);
    }
    if has_duplicates(invoices) {
        return Err(BatchError::DuplicateInvoice);
    }
    Ok(())
}

/// Whether an invoice key appears more than once.
pub fn has_duplicates(invoices: &[BytesN<32>]) -> bool {
    let mut seen: Vec<&BytesN<32>> = Vec::with_capacity(invoices.len());
    for invoice in invoices {
        if seen.contains(&invoice) {
            return true;
        }
        seen.push(invoice);
    }
    false
}

/// Return the invoice keys in ascending lexicographic order of their raw
/// unsigned bytes (byte 0 first).
pub fn sorted(invoices: &[BytesN<32>]) -> Vec<BytesN<32>> {
    let mut ordered: Vec<BytesN<32>> = invoices.to_vec();
    ordered.sort_by_key(|left| left.to_array());
    ordered
}

/// Build the byte string that is hashed to derive a batch id.
///
/// The sorted 32-byte keys are written in full, each followed by a `|`
/// separator. Ordering is the raw-byte order defined by [`sorted`].
pub fn id_preimage(invoices: &[BytesN<32>]) -> Vec<u8> {
    let mut data: Vec<u8> = Vec::new();
    for invoice in sorted(invoices) {
        data.extend_from_slice(&invoice.to_array());
        data.push(SEPARATOR);
    }
    data
}

/// Derive the batch id for a set of invoice keys.
///
/// The id is `B` followed by the first 16 hex characters of the SHA-256
/// digest of the sorted, separator-joined 32-byte keys. It is stable across
/// runs and machines, so the same invoices always group under the same batch.
pub fn derive_batch_id(env: &Env, invoices: &[BytesN<32>]) -> Symbol {
    let data = id_preimage(invoices);
    let digest = env.crypto().sha256(&Bytes::from_slice(env, &data));
    let bytes = digest.to_array();

    let mut id = String::with_capacity(BATCH_ID_PREFIX.len() + BATCH_ID_HEX_LEN);
    id.push_str(BATCH_ID_PREFIX);
    for byte in bytes.iter().take(BATCH_ID_HEX_LEN / 2) {
        id.push(hex_digit(byte >> 4));
        id.push(hex_digit(byte & 0x0f));
    }
    Symbol::new(env, &id)
}

/// The hex digit for a nibble.
fn hex_digit(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        _ => (b'a' + nibble - 10) as char,
    }
}
