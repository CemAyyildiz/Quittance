//! Shared helpers for the contract-level tests (issue #1277).
//!
//! The pieces are deliberately contract-agnostic where they can be:
//!
//! * [`proptest_config`] gives every property test the same case count
//!   (`PROPTEST_CASES`, default 64) and a printed, replayable seed.
//! * [`StateMachine`] / [`run_state_machine`] drive a sequence of operations
//!   against a real contract and a reference model, checking invariants after
//!   every step. `tests/anchor_model.rs` implements it for `QuittanceAnchor`;
//!   an escrow model test (blocked on upstream #1248, the `invoice_escrow`
//!   contract) can implement the same trait in its own file.
//! * [`AnchorHarness`] sets up an `Env` with the anchor contract and small,
//!   fixed pools of sellers and invoice ids.

// Each integration test binary compiles this module separately and uses a
// different subset of it.
#![allow(dead_code)]

use std::fmt::Debug;
use std::time::{SystemTime, UNIX_EPOCH};

use proptest::test_runner::{Config, FileFailurePersistence, RngSeed};
use quittance_receipt_hash::{DataKey, QuittanceAnchor, QuittanceAnchorClient, ReceiptAnchor};
use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
use soroban_sdk::testutils::Address as _;
use soroban_sdk::testutils::EnvTestConfig;
use soroban_sdk::{Address, Bytes, Env, String};

/// Default number of cases per property test when `PROPTEST_CASES` is unset.
pub const DEFAULT_CASES: u32 = 64;

/// Proptest configuration shared by every property test in this crate.
///
/// * `PROPTEST_CASES` sets the case count (default [`DEFAULT_CASES`]); CI pins
///   it so a run is a fixed amount of work.
/// * `PROPTEST_RNG_SEED` replays a run. When unset a seed is chosen from the
///   clock. Either way the seed is printed; the harness shows that output
///   when the test fails, next to proptest's minimal failing input.
/// * Failing inputs are also persisted next to the test source in
///   `tests/<name>.proptest-regressions` and replayed first on later runs.
pub fn proptest_config(test_binary: &str) -> Config {
    let cases = std::env::var("PROPTEST_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(DEFAULT_CASES);
    let seed = std::env::var("PROPTEST_RNG_SEED")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or_else(|| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0)
        });
    eprintln!(
        "proptest: cases={cases} seed={seed}\n  replay with: \
         PROPTEST_RNG_SEED={seed} PROPTEST_CASES={cases} cargo test --test {test_binary}"
    );
    Config {
        cases,
        rng_seed: RngSeed::Fixed(seed),
        failure_persistence: Some(Box::new(FileFailurePersistence::WithSource(
            "proptest-regressions",
        ))),
        ..Config::default()
    }
}

/// A system under test paired with its reference model.
pub trait StateMachine {
    /// One operation in a generated sequence.
    type Op: Debug;

    /// Apply `op` to both the real contract and the model, asserting the
    /// step's expected result.
    fn apply(&mut self, op: &Self::Op);

    /// Invariants that must hold between any two steps.
    fn check_invariants(&self);
}

/// Run `ops` in order, checking invariants before the first and after every
/// step. A failing assertion names the step index and the operation.
pub fn run_state_machine<M: StateMachine>(machine: &mut M, ops: &[M::Op]) {
    machine.check_invariants();
    for (step, op) in ops.iter().enumerate() {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            machine.apply(op);
            machine.check_invariants();
        }));
        if let Err(panic) = result {
            eprintln!("state machine failed at step {step}: {op:?}");
            std::panic::resume_unwind(panic);
        }
    }
}

/// Invoice ids used by the anchor tests. Includes the empty id, which the
/// contract accepts (see README "Known limitations").
pub const INVOICE_IDS: [&str; 4] = [
    "11111111-1111-1111-1111-111111111111",
    "22222222-2222-2222-2222-222222222222",
    "INV-0003",
    "",
];

/// Number of sellers in the anchor tests' address pool.
pub const SELLERS: usize = 3;

/// An `Env` with `QuittanceAnchor` registered and fixed actor pools.
pub struct AnchorHarness {
    pub env: Env,
    pub contract_id: Address,
    pub admin: Address,
    pub sellers: Vec<Address>,
    pub invoices: Vec<String>,
}

impl AnchorHarness {
    /// New harness. With `mock_all_auths` every `require_auth` passes; the
    /// auth tests build their own `Env` instead.
    pub fn new(mock_all_auths: bool) -> Self {
        // The SDK's per-Env JSON snapshots are off: property tests create
        // hundreds of Envs per run, and this crate does not commit them
        // (see .gitignore). The resource snapshot lives in tests/budget.rs.
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        if mock_all_auths {
            env.mock_all_auths();
        }
        let admin = Address::generate(&env);
        let contract_id = env.register(QuittanceAnchor, (&admin,));
        let sellers = (0..SELLERS).map(|_| Address::generate(&env)).collect();
        let invoices = INVOICE_IDS
            .iter()
            .map(|id| String::from_str(&env, id))
            .collect();
        Self {
            env,
            contract_id,
            admin,
            sellers,
            invoices,
        }
    }

    pub fn client(&self) -> QuittanceAnchorClient<'_> {
        QuittanceAnchorClient::new(&self.env, &self.contract_id)
    }

    /// Storage key for seller `s`, invoice `i` (pool indices).
    pub fn key(&self, s: usize, i: usize) -> DataKey {
        DataKey::anchor(&self.sellers[s], &self.invoices[i])
    }

    /// Read the stored record directly, without calling the contract (so no
    /// TTL bump and no auth). Panics if the entry is archived.
    pub fn stored(&self, s: usize, i: usize) -> Option<ReceiptAnchor> {
        let key = self.key(s, i);
        self.env.as_contract(&self.contract_id, || {
            self.env.storage().persistent().get(&key)
        })
    }

    /// Every stored record for every (seller, invoice) pair in the pools.
    pub fn snapshot(&self) -> Vec<Option<ReceiptAnchor>> {
        let mut out = Vec::new();
        for s in 0..self.sellers.len() {
            for i in 0..self.invoices.len() {
                out.push(self.stored(s, i));
            }
        }
        out
    }

    /// Remaining TTL (ledgers) of the persistent entry for `(s, i)`.
    pub fn ttl(&self, s: usize, i: usize) -> u32 {
        let key = self.key(s, i);
        self.env.as_contract(&self.contract_id, || {
            self.env.storage().persistent().get_ttl(&key)
        })
    }

    /// Remaining TTL (ledgers) of the contract instance.
    pub fn instance_ttl(&self) -> u32 {
        self.env.as_contract(&self.contract_id, || {
            self.env.storage().instance().get_ttl()
        })
    }
}

/// `len` bytes of `fill` as a Soroban `Bytes` digest.
pub fn digest(env: &Env, fill: u8, len: usize) -> Bytes {
    Bytes::from_slice(env, &vec![fill; len])
}
