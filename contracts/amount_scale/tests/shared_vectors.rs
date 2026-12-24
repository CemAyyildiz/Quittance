use quittance_amount_scale::{format_stroops, parse_amount_to_stroops};
use serde_json::Value;

const SHARED_VECTORS: &str = include_str!("../../../testdata/shared-vectors.json");

#[test]
fn amount_boundaries_match_shared_vectors() {
    let vectors: Value =
        serde_json::from_str(SHARED_VECTORS).expect("shared vectors must be valid JSON");

    for vector in vectors["amounts"]
        .as_array()
        .expect("amount vectors are an array")
    {
        let amount = vector["amount"].as_str().unwrap();
        let expected_valid = vector["valid"].as_bool().unwrap();
        let actual = parse_amount_to_stroops(amount);

        assert_eq!(actual.is_some(), expected_valid, "{amount}");
        if let Some(stroops) = actual {
            assert_eq!(
                stroops.to_string(),
                vector["stroops"].as_str().unwrap(),
                "{amount}",
            );
            assert_eq!(
                format_stroops(stroops).as_deref(),
                vector["formatted"].as_str(),
                "{amount}",
            );
        }
    }
}
