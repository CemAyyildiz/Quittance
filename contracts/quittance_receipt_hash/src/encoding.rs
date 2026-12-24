//! Internal encoders for receipt hash preimage construction.
//!
//! These functions are not part of the public API. They implement the
//! deterministic byte layout documented in the crate `README.md` so a
//! future Soroban contract can reproduce the same hash byte-for-byte.

#[cfg(test)]
use alloc::string::String;
use alloc::vec::Vec;

use crate::domain::DomainSeparator;
use crate::receipt::ReceiptFields;

/// Current preimage version (encoded as `u32_be(VERSION)` immediately after
/// the domain block in the preimage).
///
/// Bumped only when the byte layout changes in a backward-incompatible way.
/// Adding a new field below the existing ones with a fresh, never-used tag
/// is backward-compatible and does NOT require a version bump, because SHA-256
/// over the same prefix plus new bytes produces a strictly different digest.
///
/// IMPORTANT: a Soroban contract that reproduces this encoding must write
/// the `u32_be(VERSION)` block in the same position: directly after the
/// `(u32_be len(domain) || domain_bytes)` block, before any per-field writes.
/// Removing or repositioning it would silently invalidate every existing
/// receipt hash.
pub(crate) const VERSION: u32 = 1;

/// Build the full byte preimage that is fed to SHA-256.
///
/// The exact byte layout is documented in `README.md`. Quick recap:
///
/// ```text
/// SHA256(
///     u32_be(len(domain)) || domain_bytes ||
///     u32_be(version) ||
///     field("network",     passphrase_bytes) ||
///     field("tx_hash",     tx_hash_32_bytes) ||
///     field("ledger",      u32_be(ledger)) ||
///     field("seller",      seller_utf8) ||
///     field("payer",       payer_utf8) ||
///     field("amount",      i64_be(amount_stroops)) ||
///     field("asset_code",  asset_code_utf8) ||
///     field("asset_issuer", encode_optional(asset_issuer)) ||
///     field("memo",        encode_optional(memo)) ||
///     field("invoice_id",  encode_optional(invoice_id))
/// )
/// ```
pub(crate) fn build_preimage(domain: &DomainSeparator, fields: &ReceiptFields) -> Vec<u8> {
    build_preimage_from_parts(
        domain.as_bytes(),
        &PreimageParts {
            network_passphrase: fields.network_passphrase.as_bytes(),
            tx_hash: &fields.tx_hash,
            ledger: fields.ledger,
            seller: fields.seller.as_bytes(),
            payer: fields.payer.as_bytes(),
            amount_stroops: fields.amount_stroops,
            asset_code: fields.asset.code.as_bytes(),
            asset_issuer: fields.asset.issuer.as_deref().map(str::as_bytes),
            memo: fields.memo.as_deref().map(str::as_bytes),
            invoice_id: fields.invoice_id.as_deref().map(str::as_bytes),
        },
    )
}

/// Borrowed receipt fields, so the same encoder can serve the off-chain
/// `ReceiptFields` and the on-chain contract-type struct.
pub(crate) struct PreimageParts<'a> {
    pub network_passphrase: &'a [u8],
    pub tx_hash: &'a [u8; 32],
    pub ledger: u32,
    pub seller: &'a [u8],
    pub payer: &'a [u8],
    pub amount_stroops: i64,
    pub asset_code: &'a [u8],
    pub asset_issuer: Option<&'a [u8]>,
    pub memo: Option<&'a [u8]>,
    pub invoice_id: Option<&'a [u8]>,
}

/// Build the SHA-256 preimage from already-decoded field bytes.
///
/// This is the single implementation used by both the Rust hash API and the
/// Soroban contract, so the two paths cannot drift.
pub(crate) fn build_preimage_from_parts(domain: &[u8], parts: &PreimageParts<'_>) -> Vec<u8> {
    // 512 bytes is enough for the typical Quittance receipt; worst case we
    // reallocate once. The preimage is bounded because every field value is
    // length-prefixed by the writer and limited by Stellar / UUID sizes.
    let mut out = Vec::with_capacity(512);

    // Domain block: u32_be(len(domain)) || domain_bytes
    out.extend_from_slice(&(domain.len() as u32).to_be_bytes());
    out.extend_from_slice(domain);

    // Version block
    out.extend_from_slice(&VERSION.to_be_bytes());

    // Per-field tagged writes
    write_field(&mut out, b"network", parts.network_passphrase);
    write_field(&mut out, b"tx_hash", parts.tx_hash);

    let ledger_bytes = parts.ledger.to_be_bytes();
    write_field(&mut out, b"ledger", &ledger_bytes);

    write_field(&mut out, b"seller", parts.seller);
    write_field(&mut out, b"payer", parts.payer);

    let amount_bytes = parts.amount_stroops.to_be_bytes();
    write_field(&mut out, b"amount", &amount_bytes);

    write_field(&mut out, b"asset_code", parts.asset_code);
    write_field(
        &mut out,
        b"asset_issuer",
        &encode_optional_bytes(parts.asset_issuer),
    );
    write_field(&mut out, b"memo", &encode_optional_bytes(parts.memo));
    write_field(
        &mut out,
        b"invoice_id",
        &encode_optional_bytes(parts.invoice_id),
    );

    out
}

/// Write a length-prefixed tagged field.
///
/// `field(tag, value)` is encoded as:
/// `u32_be(len(tag)) || tag || u32_be(len(value)) || value`.
///
/// The tag and value are both length-prefixed so concatenated field writes
/// cannot be confused with each other: every reader always knows where the
/// next field begins.
pub(crate) fn write_field(out: &mut Vec<u8>, tag: &[u8], value: &[u8]) {
    out.extend_from_slice(&(tag.len() as u32).to_be_bytes());
    out.extend_from_slice(tag);
    out.extend_from_slice(&(value.len() as u32).to_be_bytes());
    out.extend_from_slice(value);
}

/// Encode a tagged optional string value inside a field's value slot.
///
/// - `None`            -> `[0x00]`   (1 byte)
/// - `Some(s)` -> `[0x01] || u32_be(s.len()) || s.as_bytes()`
///
/// The leading `0x00`/`0x01` flag prevents the empty-string-in-Some case from
/// being encoded identically to None, while the embedded length prefix
/// preserves uniqueness for any non-empty string.
#[cfg(test)]
pub(crate) fn encode_optional(maybe: &Option<String>) -> Vec<u8> {
    encode_optional_bytes(maybe.as_deref().map(str::as_bytes))
}

/// Byte-slice variant used by the shared preimage builder.
pub(crate) fn encode_optional_bytes(maybe: Option<&[u8]>) -> Vec<u8> {
    let mut out = Vec::with_capacity(8);
    match maybe {
        None => out.push(0x00),
        Some(bytes) => {
            out.push(0x01);
            out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
            out.extend_from_slice(bytes);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::string::ToString;
    use alloc::vec;

    #[test]
    fn optional_none_is_one_zero_byte() {
        assert_eq!(encode_optional(&None), vec![0x00]);
    }

    #[test]
    fn optional_some_is_flag_len_value() {
        let got = encode_optional(&Some("hi".to_string()));
        assert_eq!(got, vec![0x01, 0x00, 0x00, 0x00, 0x02, b'h', b'i']);
    }

    #[test]
    fn optional_empty_some_differs_from_none() {
        assert_ne!(
            encode_optional(&None),
            encode_optional(&Some(String::new()))
        );
    }

    #[test]
    fn field_writer_includes_tag_and_value_length_prefixes() {
        let mut out = Vec::new();
        write_field(&mut out, b"k", b"vv");
        // u32_be(1) || "k" || u32_be(2) || "vv"
        assert_eq!(
            out,
            vec![0x00, 0x00, 0x00, 0x01, b'k', 0x00, 0x00, 0x00, 0x02, b'v', b'v']
        );
    }
}
