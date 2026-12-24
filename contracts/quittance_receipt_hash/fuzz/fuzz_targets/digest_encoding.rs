//! Fuzz the receipt digest: `compute` / `compute_hex` never panic, are
//! deterministic, hex is 64 lowercase chars, and different domain separators
//! give different digests.
#![no_main]

use arbitrary::Arbitrary;
use libfuzzer_sys::fuzz_target;
use quittance_receipt_hash_fuzz::invariants::{check_digest_encoding, ReceiptInput};

#[derive(Arbitrary, Debug)]
struct Input {
    network: String,
    tx_hash: [u8; 32],
    ledger: u32,
    seller: String,
    payer: String,
    amount_stroops: i64,
    asset_code: String,
    asset_issuer: Option<String>,
    memo: Option<String>,
    invoice_id: Option<String>,
    domain_a: String,
    domain_b: String,
}

fuzz_target!(|i: Input| {
    let receipt = ReceiptInput {
        network: i.network,
        tx_hash: i.tx_hash,
        ledger: i.ledger,
        seller: i.seller,
        payer: i.payer,
        amount_stroops: i.amount_stroops,
        asset_code: i.asset_code,
        asset_issuer: i.asset_issuer,
        memo: i.memo,
        invoice_id: i.invoice_id,
    };
    check_digest_encoding(&receipt, &i.domain_a, &i.domain_b);
});
