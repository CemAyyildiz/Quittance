use memo_validator::{MemoValidator, MemoValidatorClient};
use serde_json::Value;
use soroban_sdk::{Env, String};

const SHARED_VECTORS: &str = include_str!("../../../testdata/shared-vectors.json");

#[test]
fn validates_shared_memo_byte_and_ascii_boundaries() {
    let vectors: Value =
        serde_json::from_str(SHARED_VECTORS).expect("shared vectors must be valid JSON");
    let env = Env::default();
    let contract_id = env.register(MemoValidator, ());
    let client = MemoValidatorClient::new(&env, &contract_id);

    for vector in vectors["memos"]
        .as_array()
        .expect("memo vectors are an array")
    {
        let value = vector["value"]
            .as_str()
            .expect("memo vector value is a string");
        let expected =
            vector["validLength"].as_bool().unwrap() && vector["printableAscii"].as_bool().unwrap();

        assert_eq!(
            client.validate(&String::from_str(&env, value)),
            expected,
            "{}",
            vector["name"].as_str().unwrap(),
        );
    }
}
