use quittance_receipt_hash::{compute_hex, Asset, DomainSeparator, ReceiptFieldsBuilder};
use serde_json::Value;

const SHARED_VECTORS: &str = include_str!("../../../testdata/shared-vectors.json");
const NETWORK: &str = "Test SDF Network ; September 2015";

fn stroops(amount: &str) -> i64 {
    let (whole, fraction) = amount.split_once('.').unwrap_or((amount, ""));
    let fractional = format!("{fraction:0<7}");
    let amount = whole.parse::<i128>().unwrap() * 10_000_000 + fractional.parse::<i128>().unwrap();
    i64::try_from(amount).expect("Stellar stroops fit signed int64")
}

fn hash_bytes(hex: &str) -> [u8; 32] {
    let mut result = [0; 32];
    for (index, byte) in result.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).unwrap();
    }
    result
}

#[test]
fn receipt_hashes_match_shared_vectors() {
    let vectors: Value =
        serde_json::from_str(SHARED_VECTORS).expect("shared vectors must be valid JSON");

    for vector in vectors["receipts"]
        .as_array()
        .expect("receipt vectors are an array")
    {
        let issuer = vector["assetIssuer"].as_str();
        let asset = match issuer {
            Some(issuer) => Asset::new(vector["assetCode"].as_str().unwrap(), issuer),
            None => Asset::native(),
        };
        let mut builder = ReceiptFieldsBuilder::default()
            .network_passphrase(NETWORK)
            .tx_hash(hash_bytes(vector["txHash"].as_str().unwrap()))
            .ledger(vector["ledger"].as_u64().unwrap() as u32)
            .seller(vector["seller"].as_str().unwrap())
            .payer(vector["payer"].as_str().unwrap())
            .amount_stroops(stroops(vector["amount"].as_str().unwrap()))
            .asset(asset);

        if let Some(memo) = vector["memo"].as_str() {
            builder = builder.memo(memo);
        }
        if let Some(invoice_id) = vector["invoiceId"].as_str() {
            builder = builder.invoice_id(invoice_id);
        }

        let fields = builder.build().expect("receipt vector fields are complete");
        assert_eq!(
            compute_hex(&DomainSeparator::quittance_v1(), &fields),
            vector["digest"].as_str().unwrap(),
            "{}",
            vector["name"].as_str().unwrap(),
        );
    }
}
