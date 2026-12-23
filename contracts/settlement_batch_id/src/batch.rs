//! Pure batch logic: validation, ordering, and deterministic batch-id
//! derivation scoped by seller.

use crate::types::{BatchError, BATCH_ID_HEX_LEN, MAX_BATCH_SIZE};
use alloc::{string::String, string::ToString, vec::Vec};
use soroban_sdk::{Address, Bytes, BytesN, Env, Symbol};

const SEPARATOR: u8 = b'|';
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
/// The seller address is included in the preimage so two sellers using the
/// exact same invoice key set get distinct batch ids.
pub fn id_preimage(seller: &Address, invoices: &[BytesN<32>]) -> Vec<u8> {
    let mut data: Vec<u8> = Vec::new();
    for byte in seller.to_string().to_bytes().iter() {
        data.push(byte);
    }
    data.push(SEPARATOR);
    for invoice in sorted(invoices) {
        data.extend_from_slice(&invoice.to_array());
        data.push(SEPARATOR);
    }
    data
}

/// Derive the batch id for `seller` and a set of invoice ids.
pub fn derive_batch_id(env: &Env, seller: &Address, invoices: &[BytesN<32>]) -> Symbol {
    let data = id_preimage(seller, invoices);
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

fn hex_digit(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        _ => (b'a' + nibble - 10) as char,
    }
}
