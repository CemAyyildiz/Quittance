use std::{env, fs, path::PathBuf};

use quittance_receipt_hash::{compute_hex, Asset, DomainSeparator, ReceiptFieldsBuilder};
use serde_json::{json, Value};

const NETWORK: &str = "Test SDF Network ; September 2015";

struct ReceiptVector {
    name: &'static str,
    tx_hash: &'static str,
    ledger: u32,
    seller: &'static str,
    payer: &'static str,
    amount: &'static str,
    asset_code: &'static str,
    asset_issuer: Option<&'static str>,
    memo: Option<&'static str>,
    invoice_id: Option<&'static str>,
}

fn stroops(amount: &str) -> i64 {
    let (whole, fraction) = amount.split_once('.').unwrap_or((amount, ""));
    let fractional = format!("{fraction:0<7}");
    let value = whole.parse::<i128>().unwrap() * 10_000_000 + fractional.parse::<i128>().unwrap();
    assert!(value >= 0);
    i64::try_from(value).expect("Stellar stroops fit signed int64")
}

fn hash_bytes(hex: &str) -> [u8; 32] {
    let mut result = [0; 32];
    for (index, byte) in result.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).unwrap();
    }
    result
}

#[allow(clippy::too_many_arguments)]
fn receipt_value(
    name: &str,
    tx_hash: &str,
    ledger: u32,
    seller: &str,
    payer: &str,
    amount: &str,
    asset_code: &str,
    asset_issuer: Option<&str>,
    memo: Option<&str>,
    invoice_id: Option<&str>,
) -> Value {
    let asset = match asset_issuer {
        Some(issuer) => Asset::new(asset_code, issuer),
        None => Asset::native(),
    };
    let mut builder = ReceiptFieldsBuilder::default()
        .network_passphrase(NETWORK)
        .tx_hash(hash_bytes(tx_hash))
        .ledger(ledger)
        .seller(seller)
        .payer(payer)
        .amount_stroops(stroops(amount))
        .asset(asset);
    if let Some(memo) = memo {
        builder = builder.memo(memo);
    }
    if let Some(invoice_id) = invoice_id {
        builder = builder.invoice_id(invoice_id);
    }
    let fields = builder
        .build()
        .expect("generated receipt fields are complete");
    let digest = compute_hex(&DomainSeparator::quittance_v1(), &fields);

    json!({
        "name": name,
        "txHash": tx_hash,
        "ledger": ledger,
        "seller": seller,
        "payer": payer,
        "amount": amount,
        "assetCode": asset_code,
        "assetIssuer": asset_issuer,
        "memo": memo,
        "invoiceId": invoice_id,
        "digest": digest
    })
}

fn receipt_vector(vector: &ReceiptVector) -> Value {
    receipt_value(
        vector.name,
        vector.tx_hash,
        vector.ledger,
        vector.seller,
        vector.payer,
        vector.amount,
        vector.asset_code,
        vector.asset_issuer,
        vector.memo,
        vector.invoice_id,
    )
}

fn next_random(state: &mut u64) -> u64 {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    *state
}

fn decimal_amount(stroops: i64) -> String {
    let whole = stroops / 10_000_000;
    let fraction = format!("{:07}", stroops % 10_000_000);
    let fraction = fraction.trim_end_matches('0');
    if fraction.is_empty() {
        whole.to_string()
    } else {
        format!("{whole}.{fraction}")
    }
}

fn main() {
    let amounts = [
        ("0", true, Some("0"), Some("0.0000000")),
        ("0.0000001", true, Some("1"), Some("0.0000001")),
        ("1.2345678", true, Some("12345678"), Some("1.2345678")),
        (
            "922337203685.4775807",
            true,
            Some("9223372036854775807"),
            Some("922,337,203,685.4775807"),
        ),
        ("1.00000000", false, None, None),
        ("-1", false, None, None),
        ("922337203685.4775808", false, None, None),
    ];
    let amount_vectors: Vec<Value> = amounts
        .iter()
        .map(|(amount, valid, stroops, formatted)| {
            let frontend_conversion_valid = *valid && *amount != "0";
            let parsing_valid = *valid;
            let mut item = json!({
                "amount": amount,
                "valid": valid,
                "frontendConversionValid": frontend_conversion_valid,
                "parsingValid": parsing_valid
            });
            if let Some(stroops) = stroops {
                item["stroops"] = json!(stroops);
            }
            if let Some(formatted) = formatted {
                item["formatted"] = json!(formatted);
            }
            item
        })
        .collect();

    let memo_vectors = [
        ("ascii-27-bytes", "a".repeat(27), 27, true),
        ("ascii-28-bytes", "a".repeat(28), 28, true),
        ("ascii-29-bytes", "a".repeat(29), 29, true),
        ("utf8-27-bytes", format!("{}a", "é".repeat(13)), 27, false),
        ("utf8-28-bytes", "é".repeat(14), 28, false),
        ("utf8-29-bytes", format!("{}a", "é".repeat(14)), 29, false),
    ];
    let memo_vectors: Vec<Value> = memo_vectors
        .iter()
        .map(|(name, value, byte_length, printable_ascii)| {
            json!({
                "name": name,
                "value": value,
                "byteLength": byte_length,
                "validLength": byte_length <= &28,
                "printableAscii": printable_ascii
            })
        })
        .collect();

    let receipt_vectors = [
        ReceiptVector {
            name: "required-fields-with-optionals-absent",
            tx_hash: "0000000000000000000000000000000000000000000000000000000000000001",
            ledger: 0,
            seller: "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR",
            payer: "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U",
            amount: "0.0000001",
            asset_code: "XLM",
            asset_issuer: None,
            memo: None,
            invoice_id: None,
        },
        ReceiptVector {
            name: "credit-asset-with-all-fields",
            tx_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            ledger: u32::MAX,
            seller: "GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG",
            payer: "GDFJHLAXAUMHA4OWPOB4P7YO72AQR2HMIUYFOXLXE2DZGM633K7HZDQP",
            amount: "922337203685.4775807",
            asset_code: "USDC",
            asset_issuer: Some("GDFJHLAXAUMHA4OWPOB4P7YO72AQR2HMIUYFOXLXE2DZGM633K7HZDQP"),
            memo: Some("Invoice €"),
            invoice_id: Some("11111111-1111-4111-8111-111111111111"),
        },
        ReceiptVector {
            name: "present-empty-optionals",
            tx_hash: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
            ledger: 1,
            seller: "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR",
            payer: "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U",
            amount: "1",
            asset_code: "XLM",
            asset_issuer: None,
            memo: Some(""),
            invoice_id: Some(""),
        },
    ];
    let mut receipts: Vec<Value> = receipt_vectors.iter().map(receipt_vector).collect();
    let addresses = [
        "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR",
        "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U",
        "GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG",
        "GDFJHLAXAUMHA4OWPOB4P7YO72AQR2HMIUYFOXLXE2DZGM633K7HZDQP",
    ];
    let mut random_state = 0x9E37_79B9_7F4A_7C15;
    for index in 0..8 {
        let mut tx_hash_bytes = [0; 32];
        for chunk in tx_hash_bytes.chunks_exact_mut(8) {
            chunk.copy_from_slice(&next_random(&mut random_state).to_be_bytes());
        }
        let tx_hash = hex::encode(tx_hash_bytes);
        let ledger = next_random(&mut random_state) as u32;
        let amount = (next_random(&mut random_state) % i64::MAX as u64 + 1) as i64;
        let amount = decimal_amount(amount);
        let seller = addresses[index % addresses.len()];
        let payer = addresses[(index + 1) % addresses.len()];
        let asset_code = if index % 2 == 0 { "XLM" } else { "USDC" };
        let asset_issuer = (asset_code == "USDC").then_some(addresses[3]);
        let memo_value = next_random(&mut random_state);
        let memo = (index % 3 != 0).then(|| format!("INV-{:08X}", memo_value as u32));
        let invoice_id = (index % 2 == 0).then(|| {
            format!(
                "11111111-1111-4111-8111-{:012x}",
                memo_value & 0xFFFF_FFFF_FFFF
            )
        });

        receipts.push(receipt_value(
            &format!("seeded-random-{index:02}"),
            &tx_hash,
            ledger,
            seller,
            payer,
            &amount,
            asset_code,
            asset_issuer,
            memo.as_deref(),
            invoice_id.as_deref(),
        ));
    }
    let vectors = json!({
        "version": 1,
        "amounts": amount_vectors,
        "memos": memo_vectors,
        "receipts": receipts
    });
    let output = serde_json::to_vec_pretty(&vectors).expect("vectors serialize");
    let output_path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../testdata/shared-vectors.json");

    if env::args().nth(1).as_deref() == Some("--check") {
        let committed = fs::read(&output_path).expect("committed vector file exists");
        let committed: Value =
            serde_json::from_slice(&committed).expect("committed vectors are valid JSON");
        assert_eq!(
            committed, vectors,
            "shared test vectors are stale; regenerate them"
        );
    } else {
        fs::write(&output_path, output).expect("write shared vectors");
        println!("Updated {}", output_path.display());
    }
}
