//! Domain separator namespace for receipt hashes.
//!
//! A `DomainSeparator` is a short label that names the subsystem that
//! produced a hash commitment. Two separators with labels that differ in any
//! byte produce completely different hashes for the same proof fields.

use alloc::vec::Vec;

/// Explicit scheme identifier for the single Quittance receipt digest
/// (issue #1263), published wherever the digest appears: the invoice DTO's
/// `receiptDigest.scheme`, the proof-digest/anchor API responses, the proof
/// document and the frontend. The byte layout it names is the one
/// [`DomainSeparator::quittance_v1`] hashes; changing that layout requires
/// a new scheme identifier.
pub const RECEIPT_DIGEST_SCHEME: &str = "quittance-receipt-v1";

/// Domain separator used to namespace Quittance receipt hashes.
///
/// The default separator is `Quittance/ReceiptHash/v1/STELLAR`. Callers that
/// need a different namespace (for example a future per-seller commitment)
/// can construct a custom one via [`DomainSeparator::new`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DomainSeparator {
    bytes: Vec<u8>,
}

impl DomainSeparator {
    /// Canonical default label for Quittance v1 receipt hashes.
    ///
    /// Format mirrors EIP-712 domain separator conventions:
    /// `<product> / <feature> / <version> / <network family>`.
    pub const DEFAULT_LABEL: &'static str = "Quittance/ReceiptHash/v1/STELLAR";

    /// Build a domain separator from an arbitrary label.
    pub fn new(label: &str) -> Self {
        Self {
            bytes: label.as_bytes().to_vec(),
        }
    }

    /// Return the default Quittance receipt hash domain separator.
    pub fn quittance_v1() -> Self {
        Self::new(Self::DEFAULT_LABEL)
    }

    /// Raw bytes of the domain label (UTF-8).
    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_stores_utf8_bytes() {
        let d = DomainSeparator::new("hello");
        assert_eq!(d.as_bytes(), b"hello");
    }

    #[test]
    fn defaults_have_expected_label() {
        assert_eq!(
            DomainSeparator::quittance_v1().as_bytes(),
            DomainSeparator::DEFAULT_LABEL.as_bytes()
        );
    }

    #[test]
    fn different_labels_produce_different_bytes() {
        assert_ne!(
            DomainSeparator::new("a").as_bytes(),
            DomainSeparator::new("b").as_bytes()
        );
    }

    #[test]
    fn empty_label_has_empty_bytes() {
        // An empty label is allowed (not rejected); it simply stores no bytes.
        assert!(DomainSeparator::new("").as_bytes().is_empty());
    }

    #[test]
    fn case_change_is_a_different_separator() {
        let lowercase_default = DomainSeparator::DEFAULT_LABEL.to_lowercase();
        assert_ne!(
            DomainSeparator::new(&lowercase_default).as_bytes(),
            DomainSeparator::quittance_v1().as_bytes()
        );
    }
}
