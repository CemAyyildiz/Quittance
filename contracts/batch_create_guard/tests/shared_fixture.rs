//! Consumes the shared fixture (`fixtures/batch-create-guard.json`) that
//! the backend batch tests also run, so the Rust rules and the TypeScript
//! mirror in `backend/src/utils/batch-create-guard.ts` cannot drift.
//!
//! The crate is dependency-free, so this parses the fixture's fixed shape
//! by hand instead of pulling in a JSON crate.

use batch_create_guard::{validate_batch, BatchError};
use std::fs;
use std::path::PathBuf;

fn fixture() -> String {
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/batch-create-guard.json");
    fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
}

/// Every `"key": "value"` string value for `key`, in file order.
fn string_values<'a>(text: &'a str, key: &str) -> Vec<&'a str> {
    let needle = format!("\"{key}\":\"");
    text.match_indices(&needle)
        .map(|(at, _)| {
            let rest = &text[at + needle.len()..];
            &rest[..rest.find('"').expect("closing quote")]
        })
        .collect()
}

/// Every `"key": <number>` value for `key`, in file order.
fn number_values(text: &str, key: &str) -> Vec<i128> {
    let needle = format!("\"{key}\":");
    text.match_indices(&needle)
        .map(|(at, _)| {
            let rest = &text[at + needle.len()..];
            let end = rest
                .find(|c: char| !(c.is_ascii_digit() || c == '-'))
                .unwrap_or(rest.len());
            rest[..end].parse().expect("fixture number")
        })
        .collect()
}

/// Every `"amountsStroops": [...]` array (of decimal strings), in order.
fn amount_arrays(text: &str) -> Vec<Vec<i128>> {
    let needle = "\"amountsStroops\":[";
    text.match_indices(needle)
        .map(|(at, _)| {
            let rest = &text[at + needle.len()..];
            let inner = &rest[..rest.find(']').expect("closing bracket")];
            inner
                .split(',')
                .map(str::trim)
                .filter(|part| !part.is_empty())
                .map(|part| part.trim_matches('"').parse().expect("fixture amount"))
                .collect()
        })
        .collect()
}

fn expected_error(name: &str) -> Option<BatchError> {
    match name {
        "Ok" => None,
        "EmptyBatch" => Some(BatchError::EmptyBatch),
        "CountExceeded" => Some(BatchError::CountExceeded),
        "TotalExceeded" => Some(BatchError::TotalExceeded),
        "NegativeAmount" => Some(BatchError::NegativeAmount),
        "ZeroAmount" => Some(BatchError::ZeroAmount),
        "InvalidMaxCount" => Some(BatchError::InvalidMaxCount),
        "InvalidMaxTotal" => Some(BatchError::InvalidMaxTotal),
        other => panic!("unknown expected value in fixture: {other}"),
    }
}

#[test]
fn shared_fixture_cases_match_validate_batch() {
    let text = fixture();
    let names = string_values(&text, "name");
    let expected = string_values(&text, "expected");
    let totals = string_values(&text, "maxTotalStroops");
    let counts = number_values(&text, "maxCount");
    let amounts = amount_arrays(&text);

    assert!(!names.is_empty(), "fixture has no cases");
    assert_eq!(names.len(), expected.len());
    assert_eq!(names.len(), totals.len());
    assert_eq!(names.len(), counts.len());
    assert_eq!(names.len(), amounts.len());

    for i in 0..names.len() {
        let max_total: i128 = totals[i].parse().expect("fixture maxTotalStroops");
        let result = validate_batch(&amounts[i], counts[i] as u32, max_total);
        assert_eq!(
            result.err(),
            expected_error(expected[i]),
            "fixture case {:?}",
            names[i]
        );
    }
}
