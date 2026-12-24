use invoice_key::{InvoiceKey, PUBLIC_PASSPHRASE, TESTNET_PASSPHRASE};

const FIXTURES: &str = include_str!("../fixtures/invoice_key_vectors.tsv");

fn fixture_rows() -> impl Iterator<Item = (&'static str, &'static str, &'static str)> {
    FIXTURES.lines().filter_map(|line| {
        let line = line.trim_end_matches('\r');
        if line.is_empty() || line.starts_with('#') {
            return None;
        }
        let mut parts = line.splitn(3, '\t');
        let network_id = parts.next().expect("network id column");
        let invoice_id = parts.next().expect("invoice id column");
        let expected = parts
            .next()
            .expect("expected key column")
            .split_whitespace()
            .next()
            .expect("expected key value");
        Some((network_id, invoice_id, expected))
    })
}

#[test]
fn fixture_keys_match_off_chain_constructor() {
    let mut count = 0;
    for (network_id, invoice_id, expected) in fixture_rows() {
        let key = InvoiceKey::derive(network_id, invoice_id);
        assert_eq!(
            format!("{key}"),
            expected,
            "fixture mismatch for network {network_id:?} id {invoice_id:?}"
        );
        count += 1;
    }
    assert!(count >= 5, "expected shared fixture rows");
}

#[test]
fn key_is_32_bytes_and_lowercase_hex() {
    let key = InvoiceKey::derive(TESTNET_PASSPHRASE, "11111111-1111-1111-1111-111111111111");
    assert_eq!(key.as_bytes().len(), 32);
    let hex = format!("{key}");
    assert_eq!(hex.len(), 64);
    assert!(hex
        .bytes()
        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')));
    assert_eq!(InvoiceKey::from_hex(&hex), Some(key));
}

#[test]
fn same_invoice_id_on_different_networks_yields_different_keys() {
    let id = "550e8400-e29b-41d4-a716-446655440000";
    let testnet = InvoiceKey::derive(TESTNET_PASSPHRASE, id);
    let public = InvoiceKey::derive(PUBLIC_PASSPHRASE, id);
    assert_ne!(testnet, public);
}

#[test]
fn upper_and_lower_case_uuid_text_hash_differently() {
    let lower = "550e8400-e29b-41d4-a716-446655440000";
    let upper = "550E8400-E29B-41D4-A716-446655440000";
    assert_ne!(
        InvoiceKey::derive(TESTNET_PASSPHRASE, lower),
        InvoiceKey::derive(TESTNET_PASSPHRASE, upper)
    );
}

#[test]
fn non_uuid_backup_ids_are_accepted() {
    let key = InvoiceKey::derive(TESTNET_PASSPHRASE, "legacy-import/INV 42");
    assert_eq!(
        key,
        InvoiceKey::derive(TESTNET_PASSPHRASE, "legacy-import/INV 42")
    );
}

#[test]
fn length_prefix_prevents_concatenation_collisions() {
    let a = InvoiceKey::derive("ab", "c");
    let b = InvoiceKey::derive("a", "bc");
    assert_ne!(a, b);
}

#[test]
fn key_order_is_lexicographic_over_raw_bytes() {
    let mut low = [0u8; 32];
    low[0] = 0x01;
    let mut high = [0u8; 32];
    high[0] = 0xff;
    assert!(InvoiceKey::from_bytes(low) < InvoiceKey::from_bytes(high));
}

#[test]
fn on_chain_constructor_matches_off_chain_constructor() {
    let env = soroban_sdk::Env::default();
    let id = "550e8400-e29b-41d4-a716-446655440000";
    let on_chain = invoice_key::invoice_key_from_env!(&env, TESTNET_PASSPHRASE, id);
    let off_chain = InvoiceKey::derive(TESTNET_PASSPHRASE, id);
    assert_eq!(on_chain, off_chain);
}
