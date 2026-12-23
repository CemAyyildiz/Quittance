use proptest::prelude::*;
use quittance_receipt_hash::{
    compute, Asset, DomainSeparator, ReceiptFields, ReceiptFieldsBuilder,
};

fn sample_fields() -> ReceiptFields {
    ReceiptFieldsBuilder::default()
        .network_passphrase("Test SDF Network ; September 2015")
        .tx_hash([0x42; 32])
        .ledger(12_345)
        .seller("GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR")
        .payer("GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U")
        .amount_stroops(100_000_000)
        .asset(Asset::new(
            "USDC",
            "GDFJHLAXAUMHA4OWPOB4P7YO72AQR2HMIUYFOXLXE2DZGM633K7HZDQP",
        ))
        .memo("INV-001")
        .invoice_id("11111111-1111-4111-8111-111111111111")
        .build()
        .expect("sample fields are complete")
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 128,
        ..ProptestConfig::default()
    })]

    #[test]
    fn changing_one_receipt_field_changes_the_digest(
        field in 0u8..10,
        value in any::<u64>(),
    ) {
        let domain = DomainSeparator::quittance_v1();
        let original = sample_fields();
        let original_digest = compute(&domain, &original);
        let mut changed = original.clone();

        match field {
            0 => changed.network_passphrase.push_str(&value.to_string()),
            1 => changed.tx_hash[0] ^= 1,
            2 => changed.ledger = changed.ledger.wrapping_add((value as u32).max(1)),
            3 => changed.seller.push_str(&value.to_string()),
            4 => changed.payer.push_str(&value.to_string()),
            5 => changed.amount_stroops = changed.amount_stroops.saturating_add((value % i64::MAX as u64) as i64 + 1),
            6 => changed.asset.code.push_str(&value.to_string()),
            7 => {
                let issuer = changed.asset.issuer.as_mut().expect("sample asset has an issuer");
                issuer.push_str(&value.to_string());
            }
            8 => changed.memo = Some(format!("{}{}", changed.memo.as_deref().unwrap_or_default(), value)),
            _ => changed.invoice_id = Some(format!("{}{}", changed.invoice_id.as_deref().unwrap_or_default(), value)),
        }

        prop_assert_ne!(compute(&domain, &changed), original_digest);
    }

    #[test]
    fn tagged_lengths_prevent_adjacent_fields_from_being_shifted(
        left in "[A-Z0-9]{1,12}",
        middle in "[A-Z0-9]{1,12}",
        right in "[A-Z0-9]{1,12}",
    ) {
        let domain = DomainSeparator::quittance_v1();
        let mut first = sample_fields();
        first.seller = format!("{left}{middle}");
        first.payer = right.clone();

        let mut shifted = sample_fields();
        shifted.seller = left;
        shifted.payer = format!("{middle}{right}");

        prop_assert_ne!(compute(&domain, &first), compute(&domain, &shifted));
    }
}
