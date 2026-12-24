//! `quittance-invoice-key` — shared 32-byte invoice key derivation.
//!
//! One Quittance invoice has one on-chain identity: a 32-byte SHA-256 key
//! derived from:
//!
//! 1. the domain separator [`DOMAIN`] (`Quittance/InvoiceKey/v1`),
//! 2. the Stellar **network id** (the canonical network passphrase), and
//! 3. the UTF-8 bytes of the invoice id, exactly as stored (no case folding).
//!
//! The preimage is length-prefixed so different field boundaries can never
//! collide:
//!
//! ```text
//! SHA256(
//!     u32_be(len(DOMAIN))     || DOMAIN bytes ||
//!     u32_be(len(network_id)) || network_id UTF-8 ||
//!     u32_be(len(invoice_id)) || invoice_id UTF-8
//! )
//! ```
//!
//! # On-chain and off-chain constructors
//!
//! - [`InvoiceKey::derive`] is pure Rust (via the `sha2` crate) and works in
//!   contracts and off-chain tools without a Soroban `Env`.
//! - [`invoice_key_from_env!`] hashes the same preimage with the Soroban host
//!   function `env.crypto().sha256`. The macro expands in the caller's crate,
//!   so it uses whatever `soroban-sdk` version that crate pins (25 or 27).
//!   This crate itself has no `soroban-sdk` dependency, so all SDK-pinned
//!   consumers compile against it.
//!
//! Both constructors produce byte-identical keys. The TypeScript mirrors in
//! `backend/src/utils/invoice-key.ts` and `frontend/lib/invoiceKey.ts` use the
//! same byte layout and are checked against the shared fixture file
//! `fixtures/invoice_key_vectors.tsv`.
//!
//! # Case sensitivity
//!
//! The invoice id is hashed as raw UTF-8 bytes with no normalisation.
//! `550e8400-e29b-41d4-a716-446655440000` and
//! `550E8400-E29B-41D4-A716-446655440000` therefore hash to different keys.
//! Imported backup ids that are not UUIDs are accepted as-is.

#![no_std]
#![deny(unsafe_code)]
#![deny(missing_docs)]

/// Domain separator for Quittance invoice keys (v1).
///
/// Changing this label, the field order, or the length prefix encoding is a
/// breaking change to every consumer.
pub const DOMAIN: &[u8] = b"Quittance/InvoiceKey/v1";

/// Canonical Stellar testnet network passphrase, used as the network id.
pub const TESTNET_PASSPHRASE: &str = "Test SDF Network ; September 2015";

/// Canonical Stellar public network passphrase, used as the network id.
pub const PUBLIC_PASSPHRASE: &str = "Public Global Stellar Network ; September 2015";

/// A 32-byte Quittance invoice key.
///
/// The byte array is the SHA-256 digest of the preimage described in the
/// crate docs. Keys are ordered lexicographically by raw unsigned byte value
/// (byte 0 first), which is the ordering used by settlement batches.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, PartialOrd, Ord)]
pub struct InvoiceKey([u8; 32]);

impl InvoiceKey {
    /// Length of an invoice key in bytes.
    pub const LEN: usize = 32;

    /// Wrap already-computed key bytes.
    pub const fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// Borrow the raw 32 key bytes.
    pub const fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// Copy the raw 32 key bytes.
    pub const fn to_bytes(self) -> [u8; 32] {
        self.0
    }

    /// Derive the key in pure Rust (off-chain and test constructor).
    ///
    /// `network_id` is the Stellar network passphrase and `invoice_id` is the
    /// exact UTF-8 invoice id string.
    pub fn derive(network_id: &str, invoice_id: &str) -> Self {
        use sha2::{Digest, Sha256};

        let mut hasher = Sha256::new();
        write_preimage(network_id, invoice_id, |chunk| hasher.update(chunk));
        let digest = hasher.finalize();
        let mut out = [0u8; 32];
        out.copy_from_slice(&digest[..]);
        Self(out)
    }

    /// Return the key as lowercase hexadecimal.
    pub fn to_hex(self) -> [u8; 64] {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = [0u8; 64];
        let mut index = 0;
        while index < 32 {
            let byte = self.0[index];
            out[index * 2] = HEX[(byte >> 4) as usize];
            out[index * 2 + 1] = HEX[(byte & 0x0f) as usize];
            index += 1;
        }
        out
    }

    /// Convert a lowercase or uppercase 64-character hex string to a key.
    ///
    /// Returns `None` when the input is not exactly 64 hex characters.
    pub fn from_hex(hex: &str) -> Option<Self> {
        let bytes = hex.as_bytes();
        if bytes.len() != 64 {
            return None;
        }
        let mut out = [0u8; 32];
        for (index, pair) in bytes.chunks_exact(2).enumerate() {
            let high = hex_nibble(pair[0])?;
            let low = hex_nibble(pair[1])?;
            out[index] = (high << 4) | low;
        }
        Some(Self(out))
    }
}

impl core::fmt::Display for InvoiceKey {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        let hex = self.to_hex();
        for byte in hex {
            f.write_str(core::str::from_utf8(&[byte]).map_err(|_| core::fmt::Error)?)?;
        }
        Ok(())
    }
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Stream the canonical preimage in chunks.
///
/// Callers that hash with a streaming hasher (for example `env.crypto()`
/// wrappers) receive the length-prefixed domain, network id and invoice id
/// chunks in order. Concatenating the chunks yields the exact SHA-256 preimage.
pub fn write_preimage(network_id: &str, invoice_id: &str, mut write: impl FnMut(&[u8])) {
    write(&(DOMAIN.len() as u32).to_be_bytes());
    write(DOMAIN);
    write(&(network_id.len() as u32).to_be_bytes());
    write(network_id.as_bytes());
    write(&(invoice_id.len() as u32).to_be_bytes());
    write(invoice_id.as_bytes());
}

/// Derive an [`InvoiceKey`] on chain with `env.crypto().sha256`.
///
/// The macro expands in the calling crate and uses that crate's
/// `soroban_sdk`, so it compiles with SDK 25 and SDK 27 alike. Pass a
/// reference to the contract environment:
///
/// ```ignore
/// use invoice_key::{invoice_key_from_env, TESTNET_PASSPHRASE};
///
/// let key = invoice_key_from_env!(&env, TESTNET_PASSPHRASE, invoice_id);
/// ```
///
/// The result is identical to `InvoiceKey::derive(network_id, invoice_id)`.
#[macro_export]
macro_rules! invoice_key_from_env {
    ($env:expr, $network_id:expr, $invoice_id:expr) => {{
        let env: &::soroban_sdk::Env = $env;
        let mut preimage = ::soroban_sdk::Bytes::new(env);
        $crate::write_preimage($network_id, $invoice_id, |chunk: &[u8]| {
            preimage.append(&::soroban_sdk::Bytes::from_slice(env, chunk));
        });
        let digest = env.crypto().sha256(&preimage);
        $crate::InvoiceKey::from_bytes(digest.to_array())
    }};
}
