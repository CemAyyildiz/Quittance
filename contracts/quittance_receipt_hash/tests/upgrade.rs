//! Two-build upgrade and migration test (issue #1234).
//!
//! The previous layout is compiled from the source-only fixture under
//! `tests/fixtures/legacy_anchor`, deployed as Wasm, filled with anchors, then
//! upgraded to the current crate's Wasm. No `.wasm` binary is committed; both
//! builds run inside this test with their own target directories so they do
//! not contend with the outer `cargo test` lock.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use quittance_receipt_hash::{
    AnchorError, MigrationEntry, QuittanceAnchorClient, ReceiptAnchor, SCHEMA_VERSION_CURRENT,
    SCHEMA_VERSION_LEGACY,
};
use soroban_sdk::testutils::{Address as _, Events};
use soroban_sdk::xdr::ContractEventBody;
use soroban_sdk::{
    symbol_short, Address, Bytes, BytesN, Env, IntoVal, String, Symbol, TryFromVal, Val, Vec,
};

const WASM_TARGET: &str = "wasm32v1-none";

fn manifest_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn build_wasm(manifest: &Path, package: &str, lib: &str, label: &str) -> std::vec::Vec<u8> {
    let target_dir =
        std::env::temp_dir().join(format!("quittance-wasm-{}-{label}", std::process::id()));
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_string());
    let status = Command::new(cargo)
        .arg("build")
        .arg("--release")
        .arg("--target")
        .arg(WASM_TARGET)
        .arg("--manifest-path")
        .arg(manifest)
        .arg("-p")
        .arg(package)
        .env("CARGO_TARGET_DIR", &target_dir)
        .status()
        .expect("cargo must be available to build the Wasm fixtures");
    assert!(
        status.success(),
        "building {package} for {WASM_TARGET} failed"
    );

    let wasm = target_dir
        .join(WASM_TARGET)
        .join("release")
        .join(format!("{lib}.wasm"));
    std::fs::read(&wasm).unwrap_or_else(|error| panic!("cannot read {}: {error}", wasm.display()))
}

fn legacy_wasm() -> &'static [u8] {
    static WASM: OnceLock<std::vec::Vec<u8>> = OnceLock::new();
    WASM.get_or_init(|| {
        build_wasm(
            &manifest_dir().join("tests/fixtures/legacy_anchor/Cargo.toml"),
            "legacy-anchor-fixture",
            "legacy_anchor_fixture",
            "legacy",
        )
    })
}

fn current_wasm() -> &'static [u8] {
    static WASM: OnceLock<std::vec::Vec<u8>> = OnceLock::new();
    WASM.get_or_init(|| {
        build_wasm(
            &manifest_dir().parent().unwrap().join("Cargo.toml"),
            "quittance-receipt-hash",
            "quittance_receipt_hash",
            "current",
        )
    })
}

fn digest(env: &Env, fill: u8) -> Bytes {
    Bytes::from_array(env, &[fill; 32])
}

fn plan(env: &Env, entries: &[(usize, &Address, &str)]) -> Vec<MigrationEntry> {
    let mut out = Vec::new(env);
    for (_, seller, id) in entries {
        out.push_back(MigrationEntry {
            invoice_id: String::from_str(env, id),
            seller: (*seller).clone(),
        });
    }
    out
}

fn last_topic(env: &Env) -> Symbol {
    let events = env.events().all();
    let event = events.events().last().expect("an event must be published");
    let ContractEventBody::V0(body) = &event.body;
    let value = Val::try_from_val(env, body.topics.first().unwrap()).unwrap();
    Symbol::try_from_val(env, &value).unwrap()
}

const IDS: [&str; 4] = [
    "11111111-1111-1111-1111-111111111111",
    "22222222-2222-2222-2222-222222222222",
    "33333333-3333-3333-3333-333333333333",
    "44444444-4444-4444-4444-444444444444",
];

#[test]
fn legacy_deployment_upgrades_and_migrates_in_batches() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let seller_a = Address::generate(&env);
    let seller_b = Address::generate(&env);

    // 1. Deploy the previous layout and write anchors into instance storage.
    let legacy_hash = env
        .deployer()
        .upload_contract_wasm(Bytes::from_slice(&env, legacy_wasm()));
    let deployer = Address::generate(&env);
    let legacy_id = env
        .deployer()
        .with_address(deployer, BytesN::from_array(&env, &[7u8; 32]))
        .deploy_v2(legacy_hash, (admin.clone(),));
    for (index, id) in IDS.iter().enumerate() {
        let invoice = String::from_str(&env, id);
        let seller = if index % 2 == 0 {
            seller_a.clone()
        } else {
            seller_b.clone()
        };
        env.invoke_contract::<()>(
            &legacy_id,
            &Symbol::new(&env, "anchor"),
            (seller, invoice, digest(&env, index as u8 + 1)).into_val(&env),
        );
    }

    // 2. Upgrade to the current Wasm through the previous upgrade entry point.
    let current_hash = env
        .deployer()
        .upload_contract_wasm(Bytes::from_slice(&env, current_wasm()));
    env.invoke_contract::<()>(
        &legacy_id,
        &Symbol::new(&env, "upgrade"),
        (current_hash.clone(),).into_val(&env),
    );

    let client = QuittanceAnchorClient::new(&env, &legacy_id);
    assert_eq!(client.version().schema, SCHEMA_VERSION_LEGACY);

    // 3. Existing anchors remain readable before migration.
    for (index, id) in IDS.iter().enumerate() {
        let invoice = String::from_str(&env, id);
        let seller = if index % 2 == 0 { &seller_a } else { &seller_b };
        let record = client
            .get_anchor(seller, &invoice)
            .expect("legacy anchor must stay readable");
        assert_eq!(record.digest.to_array(), [index as u8 + 1; 32]);
    }

    // 4. Writes are blocked until the schema reaches the final version.
    assert_eq!(
        client
            .try_anchor(&seller_a, &String::from_str(&env, IDS[0]), &digest(&env, 9))
            .unwrap_err()
            .unwrap(),
        AnchorError::MigrationInProgress
    );

    // 5. Non-admin upgrade and migration attempts fail.
    env.set_auths(&[]);
    assert!(client.try_upgrade(&current_hash).is_err());
    assert!(client
        .try_migrate(&1, &plan(&env, &[(0, &seller_a, IDS[0])]))
        .is_err());
    env.mock_all_auths();

    // 6. Partial migration: three plan entries, two per call.
    let mappings = plan(
        &env,
        &[
            (0, &seller_a, IDS[0]),
            (1, &seller_b, IDS[1]),
            (2, &seller_a, IDS[2]),
        ],
    );
    let first = client.migrate(&2, &mappings);
    assert_eq!(first.migrated, 2);
    assert_eq!(first.remaining, 1);
    assert_eq!(first.schema_version, 1);

    // Processed entries moved to the persistent layout; the rest still read
    // through the legacy path.
    assert_eq!(
        client
            .get_anchor(&seller_a, &String::from_str(&env, IDS[0]))
            .unwrap()
            .digest
            .to_array(),
        [1u8; 32]
    );
    assert_eq!(
        client
            .get_anchor(&seller_a, &String::from_str(&env, IDS[2]))
            .unwrap()
            .digest
            .to_array(),
        [3u8; 32]
    );

    // Writes stay blocked during migration.
    assert_eq!(
        client
            .try_anchor(&seller_a, &String::from_str(&env, IDS[3]), &digest(&env, 9))
            .unwrap_err()
            .unwrap(),
        AnchorError::MigrationInProgress
    );

    // 7. Complete the migration with an empty mapping list.
    let second = client.migrate(&10, &Vec::new(&env));
    assert_eq!(second.migrated, 3);
    assert_eq!(second.remaining, 0);
    assert_eq!(second.schema_version, SCHEMA_VERSION_CURRENT);
    assert_eq!(client.version().schema, SCHEMA_VERSION_CURRENT);

    // 8. Writes use the final layout now.
    client.anchor(
        &seller_a,
        &String::from_str(&env, "new-invoice"),
        &digest(&env, 0xaa),
    );
    assert_eq!(
        client
            .get_anchor(&seller_a, &String::from_str(&env, "new-invoice"))
            .unwrap()
            .digest
            .to_array(),
        [0xaa; 32]
    );

    // 9. The unmatched fourth legacy entry stays readable through the legacy
    //    path after completion.
    let unmatched = client
        .get_anchor(&seller_b, &String::from_str(&env, IDS[3]))
        .expect("unmatched legacy entry must stay readable");
    assert_eq!(unmatched.digest.to_array(), [4u8; 32]);
    assert!(client
        .get_legacy_anchor(&String::from_str(&env, IDS[3]))
        .is_some());

    // 10. Repeated migration calls are safe.
    let again = client.migrate(&10, &Vec::new(&env));
    assert_eq!(again.remaining, 0);
    assert_eq!(again.schema_version, SCHEMA_VERSION_CURRENT);

    // 11. The upgrade event names the old and new hashes once a hash is
    //     recorded for the deployment.
    client.record_wasm_hash(&current_hash);
    client.upgrade(&current_hash);
    assert_eq!(last_topic(&env), symbol_short!("upgrade"));
}

#[test]
fn invalid_upgrade_requests_fail_safely() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(quittance_receipt_hash::QuittanceAnchor, (&admin,));
    let client = QuittanceAnchorClient::new(&env, &contract_id);

    assert_eq!(
        client
            .try_upgrade(&BytesN::from_array(&env, &[0u8; 32]))
            .unwrap_err()
            .unwrap(),
        AnchorError::InvalidWasmHash
    );

    // A hash that was never uploaded is rejected by the host; no state changes.
    assert!(client
        .try_upgrade(&BytesN::from_array(&env, &[0xff; 32]))
        .is_err());
    assert_eq!(
        client.version().schema,
        quittance_receipt_hash::SCHEMA_VERSION_CURRENT
    );
}

#[test]
fn migration_conflicts_do_not_overwrite_an_existing_anchor() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(quittance_receipt_hash::QuittanceAnchor, (&admin,));
    let client = QuittanceAnchorClient::new(&env, &contract_id);
    let seller = Address::generate(&env);
    let invoice = String::from_str(&env, IDS[0]);

    client.anchor(&seller, &invoice, &digest(&env, 0x11));

    // Rewrite the schema marker and add a legacy entry with a different digest.
    env.as_contract(&contract_id, || {
        env.storage()
            .instance()
            .remove(&Symbol::new(&env, "SCHEMA"));
        env.storage().instance().set(
            &quittance_receipt_hash::LegacyDataKey::Anchor(invoice.clone()),
            &ReceiptAnchor {
                invoice_id: invoice.clone(),
                digest: BytesN::from_array(&env, &[0x22; 32]),
            },
        );
    });

    let mappings = plan(&env, &[(0, &seller, IDS[0])]);
    assert_eq!(
        client.try_migrate(&5, &mappings).unwrap_err().unwrap(),
        AnchorError::MigrationConflict
    );

    // The persistent anchor was not overwritten and the legacy entry remains.
    assert_eq!(
        client
            .get_anchor(&seller, &invoice)
            .unwrap()
            .digest
            .to_array(),
        [0x11; 32]
    );
    assert!(client.get_legacy_anchor(&invoice).is_some());
}

#[test]
fn malformed_migration_plans_are_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(quittance_receipt_hash::QuittanceAnchor, (&admin,));
    let client = QuittanceAnchorClient::new(&env, &contract_id);
    let seller = Address::generate(&env);
    env.as_contract(&contract_id, || {
        env.storage()
            .instance()
            .remove(&Symbol::new(&env, "SCHEMA"));
    });

    let duplicate = plan(&env, &[(0, &seller, IDS[0]), (1, &seller, IDS[0])]);
    assert_eq!(
        client.try_migrate(&5, &duplicate).unwrap_err().unwrap(),
        AnchorError::InvalidMigrationPlan
    );

    let long = "x".repeat(quittance_receipt_hash::MAX_INVOICE_ID_LEN + 1);
    let too_long = plan(&env, &[(0, &seller, long.as_str())]);
    assert_eq!(
        client.try_migrate(&5, &too_long).unwrap_err().unwrap(),
        AnchorError::InvalidMigrationPlan
    );
}

#[test]
fn limit_zero_and_empty_plans_are_safe() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let contract_id = env.register(quittance_receipt_hash::QuittanceAnchor, (&admin,));
    let client = QuittanceAnchorClient::new(&env, &contract_id);
    env.as_contract(&contract_id, || {
        env.storage()
            .instance()
            .remove(&Symbol::new(&env, "SCHEMA"));
    });

    let status = client.migrate(&0, &Vec::new(&env));
    assert_eq!(status.migrated, 0);
    assert_eq!(status.remaining, 0);
    assert_eq!(status.schema_version, SCHEMA_VERSION_LEGACY);

    // An empty plan asserts there is nothing to migrate and completes.
    let done = client.migrate(&5, &Vec::new(&env));
    assert_eq!(done.schema_version, SCHEMA_VERSION_CURRENT);
}
