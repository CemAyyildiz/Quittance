//! Stable-toolchain mirror of the cargo-fuzz targets (issue #1277).
//!
//! The invariants themselves live in `fuzz/src/invariants.rs` and are
//! included here by path, so the fuzz targets and this bounded proptest check
//! exactly the same properties. CI runs this on every push; the coverage-
//! guided fuzzer runs on a schedule (`.github/workflows/contracts-fuzz.yml`).

mod common;

#[path = "../fuzz/src/invariants.rs"]
mod invariants;

use common::proptest_config;
use invariants::{check_decode_anchor_args, check_digest_encoding, env, ReceiptInput};
use proptest::prelude::*;

/// Mostly well-formed digests (both cases, right length), plus wrong lengths,
/// non-hex characters and arbitrary unicode.
fn digest_hex() -> impl Strategy<Value = String> {
    prop_oneof![
        3 => "[0-9a-f]{64}",
        2 => "[0-9a-fA-F]{64}",
        1 => "[0-9a-fA-F]{0,63}",
        1 => "[0-9a-fA-F]{65,130}",
        1 => "[0-9a-fA-Fg-zG-Z ]{64}",
        1 => any::<String>(),
    ]
}

fn opt_string() -> impl Strategy<Value = Option<String>> {
    proptest::option::of(any::<String>())
}

fn receipt_input() -> impl Strategy<Value = ReceiptInput> {
    (
        (any::<String>(), any::<[u8; 32]>(), any::<u32>()),
        (any::<String>(), any::<String>(), any::<i64>()),
        (any::<String>(), opt_string(), opt_string(), opt_string()),
    )
        .prop_map(
            |(
                (network, tx_hash, ledger),
                (seller, payer, amount_stroops),
                (asset_code, asset_issuer, memo, invoice_id),
            )| ReceiptInput {
                network,
                tx_hash,
                ledger,
                seller,
                payer,
                amount_stroops,
                asset_code,
                asset_issuer,
                memo,
                invoice_id,
            },
        )
}

proptest! {
    #![proptest_config(proptest_config("fuzz_invariants"))]

    #[test]
    fn decode_anchor_args(invoice_id in any::<String>(), hex in digest_hex()) {
        check_decode_anchor_args(&env(), &invoice_id, &hex);
    }

    #[test]
    fn digest_encoding(
        input in receipt_input(),
        domain_a in any::<String>(),
        domain_b in prop_oneof![any::<String>(), Just("Quittance/ReceiptHash/v1/STELLAR".to_string())],
    ) {
        check_digest_encoding(&input, &domain_a, &domain_b);
    }

    /// Same fields, same domain: the "differing domains" branch must not
    /// fire, and equal domains must agree.
    #[test]
    fn digest_encoding_same_domain(input in receipt_input(), domain in any::<String>()) {
        check_digest_encoding(&input, &domain, &domain);
    }
}
