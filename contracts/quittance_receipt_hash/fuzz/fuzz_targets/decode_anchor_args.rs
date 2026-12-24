//! Fuzz `ReceiptAnchor::new(seller, invoice_id, digest_hex, ledger, at)`:
//! never panics; `Ok` implies a 32-byte digest whose hex round-trips lowercased.
#![no_main]

use arbitrary::Arbitrary;
use libfuzzer_sys::fuzz_target;
use quittance_receipt_hash_fuzz::invariants::{check_decode_anchor_args, env};

#[derive(Arbitrary, Debug)]
struct Input {
    invoice_id: String,
    digest_hex: String,
}

fuzz_target!(|input: Input| {
    check_decode_anchor_args(&env(), &input.invoice_id, &input.digest_hex);
});
