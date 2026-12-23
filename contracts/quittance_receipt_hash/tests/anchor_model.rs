//! Stateful property test: random `anchor` / `get_anchor` sequences against a
//! reference model (issue #1277).
//!
//! The model is a `BTreeMap<(seller, invoice), [u8; 32]>`. After every step
//! the whole contract state (every seller x invoice pair in the pools) must
//! equal the model, which checks:
//!
//! * write-once per `(seller, invoice)`: a second write returns
//!   `AlreadyAnchored` and leaves the first value in place;
//! * isolation: a write for one seller never changes another seller's record,
//!   including when two sellers use the same invoice id;
//! * invalid digests (lengths 0, 31, 33, 64, ...) write nothing;
//! * reads never change any stored record.
//!
//! Case count: `PROPTEST_CASES` (default 64). Replay: see the seed printed on
//! failure, or `tests/anchor_model.proptest-regressions`.

mod common;

use std::collections::btree_map::Entry;
use std::collections::BTreeMap;

use common::{proptest_config, run_state_machine, AnchorHarness, StateMachine, SELLERS};
use proptest::prelude::*;
use quittance_receipt_hash::{AnchorError, DIGEST_LEN};
use soroban_sdk::{Bytes, BytesN};

#[derive(Clone, Debug)]
enum Op {
    Anchor {
        seller: usize,
        invoice: usize,
        digest: Vec<u8>,
    },
    Get {
        seller: usize,
        invoice: usize,
    },
}

struct AnchorModel {
    h: AnchorHarness,
    model: BTreeMap<(usize, usize), [u8; DIGEST_LEN]>,
}

impl AnchorModel {
    fn new() -> Self {
        Self {
            h: AnchorHarness::new(true),
            model: BTreeMap::new(),
        }
    }

    fn expected(&self, s: usize, i: usize) -> Option<[u8; DIGEST_LEN]> {
        self.model.get(&(s, i)).copied()
    }
}

impl StateMachine for AnchorModel {
    type Op = Op;

    fn apply(&mut self, op: &Op) {
        let client = self.h.client();
        match op {
            Op::Anchor {
                seller,
                invoice,
                digest,
            } => {
                let (s, i) = (*seller, *invoice);
                let bytes = Bytes::from_slice(&self.h.env, digest);
                let got = client.try_anchor(&self.h.sellers[s], &self.h.invoices[i], &bytes);

                // Same check order as the contract: duplicate first, then length.
                match self.model.entry((s, i)) {
                    Entry::Occupied(_) => {
                        assert_eq!(got, Err(Ok(AnchorError::AlreadyAnchored)));
                    }
                    Entry::Vacant(_) if digest.len() != DIGEST_LEN => {
                        assert_eq!(got, Err(Ok(AnchorError::InvalidDigest)));
                    }
                    Entry::Vacant(slot) => {
                        assert_eq!(got, Ok(Ok(())));
                        let mut raw = [0u8; DIGEST_LEN];
                        raw.copy_from_slice(digest);
                        slot.insert(raw);
                    }
                }
            }
            Op::Get { seller, invoice } => {
                let (s, i) = (*seller, *invoice);
                let before = self.h.snapshot();
                let got = client.get_anchor(&self.h.sellers[s], &self.h.invoices[i]);
                let after = self.h.snapshot();

                assert_eq!(before, after, "a read changed stored records");
                match (got, self.expected(s, i)) {
                    (None, None) => {}
                    (Some(record), Some(want)) => {
                        assert_eq!(record.invoice_id, self.h.invoices[i]);
                        assert_eq!(record.digest, BytesN::from_array(&self.h.env, &want));
                    }
                    (got, want) => panic!("get_anchor({s}, {i}) = {got:?}, model = {want:?}"),
                }
            }
        }
    }

    fn check_invariants(&self) {
        for s in 0..SELLERS {
            for i in 0..self.h.invoices.len() {
                let stored = self.h.stored(s, i).map(|r| {
                    assert_eq!(r.invoice_id, self.h.invoices[i]);
                    r.digest.to_array()
                });
                assert_eq!(
                    stored,
                    self.expected(s, i),
                    "contract state diverged from model at seller {s}, invoice {i}"
                );
            }
        }
    }
}

/// Valid 32-byte digests most of the time, plus the wrong lengths the issue
/// calls out and a few arbitrary ones.
fn digest_strategy() -> impl Strategy<Value = Vec<u8>> {
    prop_oneof![
        6 => proptest::collection::vec(any::<u8>(), DIGEST_LEN),
        1 => Just(Vec::new()),
        1 => proptest::collection::vec(any::<u8>(), 31),
        1 => proptest::collection::vec(any::<u8>(), 33),
        1 => proptest::collection::vec(any::<u8>(), 64),
        1 => proptest::collection::vec(any::<u8>(), 0..80),
    ]
}

fn op_strategy(
    invoices: impl Strategy<Value = usize> + Clone + 'static,
) -> impl Strategy<Value = Op> {
    prop_oneof![
        3 => (0..SELLERS, invoices.clone(), digest_strategy()).prop_map(|(seller, invoice, digest)| {
            Op::Anchor { seller, invoice, digest }
        }),
        2 => (0..SELLERS, invoices).prop_map(|(seller, invoice)| Op::Get { seller, invoice }),
    ]
}

proptest! {
    #![proptest_config(proptest_config("anchor_model"))]

    /// Any mix of sellers and invoice ids from the pools.
    #[test]
    fn anchor_matches_model(ops in proptest::collection::vec(op_strategy(0..common::INVOICE_IDS.len()), 1..40)) {
        run_state_machine(&mut AnchorModel::new(), &ops);
    }

    /// Every operation targets the same invoice id, so sellers always collide
    /// on it: the case the old invoice-id-only key got wrong.
    #[test]
    fn sellers_sharing_an_invoice_id_stay_isolated(ops in proptest::collection::vec(op_strategy(Just(0usize)), 1..30)) {
        run_state_machine(&mut AnchorModel::new(), &ops);
    }
}

/// A fixed sequence for the front-running scenario, so it runs on every
/// `cargo test` regardless of what the random sequences happen to cover.
#[test]
fn front_running_seller_does_not_block_the_real_seller() {
    let ok = |b: u8| vec![b; DIGEST_LEN];
    let ops = [
        Op::Anchor {
            seller: 1,
            invoice: 0,
            digest: ok(0xee),
        },
        Op::Anchor {
            seller: 0,
            invoice: 0,
            digest: ok(0xab),
        },
        Op::Anchor {
            seller: 0,
            invoice: 0,
            digest: ok(0xcd),
        },
        Op::Anchor {
            seller: 2,
            invoice: 0,
            digest: vec![0x01; 31],
        },
        Op::Get {
            seller: 0,
            invoice: 0,
        },
        Op::Get {
            seller: 1,
            invoice: 0,
        },
        Op::Get {
            seller: 2,
            invoice: 0,
        },
    ];
    let mut m = AnchorModel::new();
    run_state_machine(&mut m, &ops);
    assert_eq!(m.model.len(), 2);
}
