//! Resource budget snapshot for every entry point (issue #1277).
//!
//! Measures each scenario with `env.cost_estimate().resources()` (the last
//! top-level invocation) and compares it with the committed
//! `test_snapshots/budget.json`:
//!
//! * **Entry counts** (disk/memory read entries, write entries) must match
//!   exactly. They are structural: a change means the contract now touches a
//!   different set of ledger entries, which is always worth a review.
//! * **CPU instructions, memory bytes, read/write bytes** may grow by up to
//!   [`TOLERANCE_PERCENT`] or a small absolute slack, whichever is larger, so
//!   that an SDK/host patch release that re-tunes cost models does not fail CI.
//!   Growth beyond that fails.
//! * Shrinking figures pass and print a note suggesting a snapshot refresh.
//!
//! Regenerate after an intended change with:
//!
//! ```text
//! UPDATE_BUDGET_SNAPSHOT=1 cargo test --test budget
//! ```
//!
//! The contract is registered natively (not as Wasm), so VM instantiation
//! and Wasm execution costs are not included: the figures track the host
//! work the contract asks for, which is what changes when the contract does.

mod common;

use std::path::PathBuf;

use common::{digest, AnchorHarness};
use quittance_receipt_hash::DIGEST_LEN;
use serde_json::{json, Map, Value};

/// Allowed growth for tolerance-checked figures, in percent.
const TOLERANCE_PERCENT: i64 = 10;

/// (field, absolute slack). Slack 0 with `exact = true` means exact match.
struct Metric {
    name: &'static str,
    exact: bool,
    slack: i64,
}

const METRICS: &[Metric] = &[
    Metric {
        name: "instructions",
        exact: false,
        slack: 2_000,
    },
    Metric {
        name: "mem_bytes",
        exact: false,
        slack: 512,
    },
    Metric {
        name: "disk_read_entries",
        exact: true,
        slack: 0,
    },
    Metric {
        name: "memory_read_entries",
        exact: true,
        slack: 0,
    },
    Metric {
        name: "write_entries",
        exact: true,
        slack: 0,
    },
    Metric {
        name: "disk_read_bytes",
        exact: false,
        slack: 16,
    },
    Metric {
        name: "write_bytes",
        exact: false,
        slack: 16,
    },
];

fn measure(h: &AnchorHarness) -> Value {
    let r = h.env.cost_estimate().resources();
    json!({
        "instructions": r.instructions,
        "mem_bytes": r.mem_bytes,
        "disk_read_entries": r.disk_read_entries,
        "memory_read_entries": r.memory_read_entries,
        "write_entries": r.write_entries,
        "disk_read_bytes": r.disk_read_bytes,
        "write_bytes": r.write_bytes,
    })
}

/// Run every scenario in a fresh environment and collect its figures.
fn scenarios() -> Map<String, Value> {
    let mut out = Map::new();

    let h = AnchorHarness::new(true);
    let d = digest(&h.env, 0xab, DIGEST_LEN);
    h.client().anchor(&h.sellers[0], &h.invoices[0], &d);
    out.insert("anchor_success".into(), measure(&h));

    let res = h.client().try_anchor(&h.sellers[0], &h.invoices[0], &d);
    assert!(res.is_err());
    out.insert("anchor_already_anchored".into(), measure(&h));

    assert!(h
        .client()
        .get_anchor(&h.sellers[0], &h.invoices[0])
        .is_some());
    out.insert("get_anchor_hit".into(), measure(&h));

    let h = AnchorHarness::new(true);
    assert!(h
        .client()
        .get_anchor(&h.sellers[0], &h.invoices[0])
        .is_none());
    out.insert("get_anchor_miss".into(), measure(&h));

    out
}

fn snapshot_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("test_snapshots/budget.json")
}

#[test]
fn resource_budget_matches_snapshot() {
    let current = scenarios();
    let path = snapshot_path();

    if std::env::var_os("UPDATE_BUDGET_SNAPSHOT").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let text = serde_json::to_string_pretty(&Value::Object(current)).unwrap();
        std::fs::write(&path, text + "\n").unwrap();
        eprintln!("wrote {}", path.display());
        return;
    }

    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "cannot read {}: {e}\nrun `UPDATE_BUDGET_SNAPSHOT=1 cargo test --test budget`",
            path.display()
        )
    });
    let baseline: Map<String, Value> = serde_json::from_str(&text).expect("valid budget.json");

    let mut failures = Vec::new();
    for (scenario, figures) in &current {
        let Some(base) = baseline.get(scenario) else {
            failures.push(format!("{scenario}: missing from snapshot"));
            continue;
        };
        for m in METRICS {
            let now = figures[m.name].as_i64().unwrap();
            let Some(was) = base.get(m.name).and_then(Value::as_i64) else {
                failures.push(format!("{scenario}.{}: missing from snapshot", m.name));
                continue;
            };
            let allowed = if m.exact {
                was
            } else {
                was + (was * TOLERANCE_PERCENT / 100).max(m.slack)
            };
            if m.exact && now != was {
                failures.push(format!(
                    "{scenario}.{}: {now} != {was} (entry counts must match exactly)",
                    m.name
                ));
            } else if now > allowed {
                failures.push(format!(
                    "{scenario}.{}: {now} > {was} (+{TOLERANCE_PERCENT}% / +{} allowed = {allowed})",
                    m.name, m.slack
                ));
            } else if now < was {
                eprintln!(
                    "note: {scenario}.{} shrank {was} -> {now}; consider refreshing the snapshot",
                    m.name
                );
            }
        }
    }
    for scenario in baseline.keys() {
        if !current.contains_key(scenario) {
            failures.push(format!("{scenario}: in snapshot but no longer measured"));
        }
    }

    assert!(
        failures.is_empty(),
        "resource budget regressions:\n  {}\nif intended, run `UPDATE_BUDGET_SNAPSHOT=1 cargo test --test budget`",
        failures.join("\n  ")
    );
}
