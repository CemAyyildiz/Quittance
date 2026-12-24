# quittance-receipt-hash

Domain-separated SHA-256 receipt hash for Quittance payment proofs on Stellar.

This crate computes a stable, collision-resistant 32-byte hash over the on-chain
fields of a confirmed Stellar payment. The same input bytes always produce the
same hash; using two different domain separators for the same payment produces
two different hashes. The encoding is documented in detail so that a Soroban
contract can recompute the same hash on-chain.

The crate also ships the `QuittanceAnchor` Soroban contract, which stores that
digest together with the invoice id, one persistent ledger entry per
`(seller, invoice_id)` (see [On-chain anchoring](#on-chain-anchoring)).

This crate is **not** wired into the Next.js / Express MVP demos in this PR.

## What it does

Given a Stellar payment confirmation it produces a single SHA-256 digest of the
canonical proof fields:

| Field            | Type                | Notes                                            |
|------------------|---------------------|--------------------------------------------------|
| `network`        | UTF-8 bytes         | Full network passphrase (testnet or public).    |
| `tx_hash`        | 32 raw bytes        | The transaction hash as recorded on-chain.      |
| `ledger`         | `u32` big endian    | Ledger sequence that closed the transaction.    |
| `seller`         | UTF-8 bytes         | Stellar public key (G...) of the invoice seller. |
| `payer`          | UTF-8 bytes         | Stellar public key (G...) of the invoice payer.  |
| `amount`         | `i64` big endian    | Amount in stroops (1 XLM = 10,000,000 stroops). |
| `asset_code`     | UTF-8 bytes         | `"XLM"` for native, issuer asset code otherwise. |
| `asset_issuer`   | Optional UTF-8      | `None` for native XLM, `Some(G...)` otherwise.   |
| `memo`           | Optional UTF-8      | `None` if the tx had no memo, otherwise its text. |
| `invoice_id`     | Optional UTF-8      | Optional Quittance invoice UUID for binding.     |

`amount` is `i64` because Stellar amounts (stroops) are signed 64-bit integers
on-chain - this matches the Soroban SDK `i64` representation.

## Domain separation

Each receipt hash is namespaced by a **domain separator** - a short label that
identifies which subsystem produced the commitment. The default separator for
this crate is:

```
Quittance/ReceiptHash/v1/STELLAR
```

A different label, even by one byte, produces a completely different hash for
the same proof fields.

## Encoding

The SHA-256 input is constructed byte-by-byte using a deterministic
length-prefixed tagged layout. The exact byte string is:

```
SHA256(
  u32_be(len(domain))         || domain_bytes                       ||
  u32_be(version == 1)        ||
  field("network",     passphrase_bytes)                          ||
  field("tx_hash",     tx_hash_32_bytes)                          ||
  field("ledger",      u32_be(ledger))                            ||
  field("seller",      seller_utf8_bytes)                         ||
  field("payer",       payer_utf8_bytes)                          ||
  field("amount",      i64_be(amount_stroops))                    ||
  field("asset_code",  asset_code_utf8_bytes)                     ||
  field("asset_issuer", option(asset_issuer_bytes))               ||
  field("memo",        option(memo_bytes))                        ||
  field("invoice_id",  option(invoice_id_bytes))
)
```

Where `field(tag, value)` is:

```
u32_be(len(tag))     || tag_bytes     ||
u32_be(len(value))   || value_bytes
```

And `option(maybe)` is:

```
None  -> 0x00
Some(value) -> 0x01 || u32_be(len(value)) || value
```

This layout blocks concatenation collisions: every field is wrapped in its own
length prefix and preceded by its own name tag, so two different sets of
fields can never produce the same preimage.

### Why length-extension is not a concern

SHA-256 is theoretically vulnerable to length-extension when used as a MAC.
This crate does not attempt to be a MAC. The preimage is fully public on the
Stellar ledger - any observer can read the fields the hash commits to. There
is no secret being protected. We use SHA-256 because the Soroban host exposes
exactly one hash function (`env.crypto().sha256`) and because SHA-256 is
already used everywhere in the existing Quittance backend as the canonical
hash for human review (tx fingerprints, explorer links, etc.).

## Soroban parity

Soroban's host function `env.crypto().sha256(&bytes)` and the `sha2` crate
used here both implement FIPS 180-4 SHA-256. Given identical input bytes
they return byte-identical 32-byte digests. A Soroban contract deployed in
a follow-up PR can reproduce the exact encoding above using
`env.crypto().sha256()` and the same u32 big-endian field writing logic.

## Usage

```rust
use quittance_receipt_hash::{
    Asset, DomainSeparator, ReceiptFields, compute, compute_hex,
};

let fields = ReceiptFields {
    network_passphrase: "Test SDF Network ; September 2015".to_string(),
    tx_hash: [0xab; 32],
    ledger: 12_345,
    seller: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABOFV".to_string(),
    payer:  "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBV".to_string(),
    amount_stroops: 100_000_000, // 10 XLM
    asset: Asset::native(),
    memo: Some("Invoice INV-001".to_string()),
    invoice_id: Some("11111111-1111-1111-1111-111111111111".to_string()),
};

let domain = DomainSeparator::quittance_v1();
let hash = compute(&domain, &fields);
assert_eq!(hash.as_hex().len(), 64);

let other = DomainSeparator::new("Quittance/SomeOtherSystem/v1");
let other_hash = compute(&other, &fields);
assert_ne!(hash, other_hash); // different domain -> different hash
```

## Verifying outside Rust

Because the algorithm is deterministic, you can independently recompute the
hash with any SHA-256 implementation:

1. Concatenate the byte stream documented above starting with the
   4-byte big-endian length of the domain label, followed by the
   4-byte big-endian version (`1`), followed by each (tag, value)
   length-prefixed pair in declaration order.
2. Feed the concatenation to SHA-256.
3. Compare the resulting 32-byte digest as hex.

### Pinned regression vector

The canonical sample (testnet, native XLM, 10 XLM, the seller and payer
strings used in `tests/stability.rs::sample_fields`) hashes under the
default `Quittance/ReceiptHash/v1/STELLAR` domain to the following digest:

```
45d16a23e4b9492ccd2d36951094398064db488e804d2e975f0222c4fdde8e31
```

This is also asserted by `tests/stability.rs::pinned_canonical_sample_hash`.
If you re-run `cargo run --example canonical_sample` in a working Rust
environment, you should see this exact hex.

## On-chain anchoring

The same crate also defines the Soroban contract that writes the record for a
paid invoice (`src/anchor.rs`): the invoice id plus the canonical 32-byte
digest. `QuittanceAnchor` exposes:

```text
anchor(env, seller: Address, invoice_id: String, digest: Bytes) -> Result<(), AnchorError>
get_anchor(env, seller: Address, invoice_id: String) -> Option<ReceiptAnchor>
```

The seller's address authorizes the `anchor` host-function call — the backend
never holds a signing key. `get_anchor` needs no authorization. The digest must
be exactly 32 bytes (`AnchorError::InvalidDigest` otherwise, nothing written),
and a second anchor by the same seller for the same invoice is rejected with
`AnchorError::AlreadyAnchored`, leaving the first record unchanged.

Storage layout (changed in #1277):

- **Keyed by `(seller, invoice_id)`** (`DataKey::Anchor(Address, String)`).
  Records used to be keyed by invoice id only, so any address could anchor
  another seller's invoice id first and block the real seller for good. Now a
  write can only occupy the caller's own slot; two sellers may anchor the same
  invoice id independently. `get_anchor` therefore takes the seller too.
  `ReceiptAnchor` itself (invoice id + digest) is unchanged on the wire.
- **One persistent entry per record.** Records used to live in instance
  storage, a single entry loaded on every invocation, so every call got more
  expensive as anchors accumulated and the entry would eventually hit the size
  limit. Each record is now its own persistent entry with its own TTL,
  extended to ~90 days (`TTL_EXTEND_TO`) on write and on any successful read
  that finds it below ~30 days (`TTL_THRESHOLD`). The contract instance, now a
  small fixed-size entry, is bumped on the same calls so the contract stays
  live while it is used.
- Reads never change a stored record. Their only side effect is that TTL
  extension (a footprint/rent change, not a value change).

The backend recomputes the digest and checks the paid invoice before the
wallet is asked to sign (rejecting unpaid invoices and mismatched digests off
chain, where it can see invoice state), and stores the anchoring transaction
hash on the invoice; the payer's proof page is unaffected. Nothing in the
backend or frontend calls `get_anchor`.

## Tests

```bash
cargo test                      # everything below, on stable
cargo fmt -- --check
cargo clippy --all-targets -- -D warnings
```

| File | What it checks |
|------|----------------|
| `tests/stability.rs`, `domain_separation.rs`, `field_changes.rs`, `edge_cases.rs` | Hash stability, domain separation, field independence, optional-field edge cases. |
| `src/anchor.rs` (unit) | Basic anchor/read flow, persistent (not instance) storage, a second seller cannot block an invoice id. |
| `tests/anchor_model.rs` | Stateful property test: random `anchor` / `get_anchor` sequences over 3 sellers x 4 invoice ids (incl. the empty id) and digests of length 32, 0, 31, 33, 64 and random, against a `BTreeMap` model. After every step the whole contract state must equal the model: write-once per `(seller, invoice)`, seller isolation (also with every op on one shared invoice id), invalid digests write nothing, reads change no record. |
| `tests/anchor_auth.rs` | Authorization without `mock_all_auths`: no auth, a different signer, or the seller signing different args all fail and write nothing; the seller's exact auth succeeds and `env.auths()` is exactly one `anchor(seller, invoice_id, digest)` entry with no sub-invocations; `get_anchor` needs no auth. |
| `tests/anchor_ttl.rs` | Ledger-sequence manipulation: TTLs after a write, a read above the threshold leaves the TTL alone, a read below it bumps back to the full TTL without changing the record, a miss bumps nothing, archived-entry behaviour (see Known limitations). |
| `tests/anchor_edge_cases.rs` | Empty invoice id; the longest invoice id that fits (128 bytes) and ids beyond it. |
| `tests/budget.rs` | Resource budget snapshot (below). |
| `tests/fuzz_invariants.rs` | The fuzz targets' invariants as bounded proptests, so stable CI runs them. |

`tests/common/mod.rs` holds the shared harness: a `StateMachine` trait and
driver (real contract + reference model, invariants after every step), the
shared proptest config, and an `AnchorHarness` with fixed actor pools. An
escrow model test can implement the same trait once the escrow contract
exists (see Known limitations).

### Property tests: case count and replaying a failure

- `PROPTEST_CASES` sets the number of cases per property (default **64**; CI
  uses 256).
- Every run picks a seed (or takes `PROPTEST_RNG_SEED`) and prints it with a
  ready-made replay command; the test harness shows that line when a test
  fails, next to proptest's shrunk minimal failing input:

  ```text
  proptest: cases=256 seed=1734950000123456789
    replay with: PROPTEST_RNG_SEED=1734950000123456789 PROPTEST_CASES=256 cargo test --test anchor_model
  ```

- Failing inputs are also saved to `tests/<test>.proptest-regressions` and
  replayed first on the next run; commit that file to keep the regression.

### Resource budget snapshot

`tests/budget.rs` measures `env.cost_estimate().resources()` for `anchor`
(success and `AlreadyAnchored`) and `get_anchor` (hit and miss) and compares
them with the committed `test_snapshots/budget.json`:

- **Entry counts** (disk/memory read entries, write entries) must match
  **exactly**. They are structural: any change means the contract touches a
  different set of ledger entries — the kind of regression this crate just
  fixed (every call loading every anchor) — so it always needs a review.
- **CPU instructions, memory bytes and read/write bytes** may grow by up to
  **10% or a small absolute slack** (2 000 instructions, 512 memory bytes,
  16 ledger bytes), whichever is larger, so an SDK/host patch release that
  re-tunes cost models does not fail CI. More growth fails the test.
- Figures that shrink pass and print a note.

After an intended change, regenerate and commit the snapshot:

```bash
UPDATE_BUDGET_SNAPSHOT=1 cargo test --test budget
```

The contract is registered natively in tests, so Wasm VM costs are not
included; the figures track the host work the contract itself asks for.

### Fuzzing

`fuzz/` is a standard cargo-fuzz crate (its own `[workspace]`), needing a
nightly toolchain and `cargo install cargo-fuzz`. Targets:

- `decode_anchor_args` — arbitrary invoice id + hex string into
  `ReceiptAnchor::new`: never panics; `Ok` exactly for 64 hex digits, with a
  32-byte digest whose `digest_hex()` is the input lowercased.
- `digest_encoding` — arbitrary receipt fields via `ReceiptFieldsBuilder`:
  `compute` / `compute_hex` never panic, are deterministic, give 64 lowercase
  hex chars, and two different domain separators give different digests.

The invariants live in `fuzz/src/invariants.rs`; `tests/fuzz_invariants.rs`
includes that same file, so stable CI checks them on every push. Hand-made
seeds are in `fuzz/corpus/<target>/seed-*`. Pass a scratch directory first so
new corpus entries do not land in the repo:

```bash
cargo +nightly fuzz run decode_anchor_args /tmp/corpus-decode fuzz/corpus/decode_anchor_args -- -max_total_time=30
cargo +nightly fuzz run digest_encoding    /tmp/corpus-digest fuzz/corpus/digest_encoding    -- -max_total_time=30
```

`.github/workflows/contracts-fuzz.yml` runs both targets weekly and on manual
dispatch for 10 minutes each.

## Known limitations

- **Archived anchors.** An anchor nobody reads for ~90 days is archived (not
  deleted). Since Protocol 23 a transaction that touches an archived entry
  restores it automatically when the entry is in its footprint (simulation
  adds it, and the transaction pays the restore fee); soroban-sdk 25's test
  host emulates this. So reading an archived anchor returns the original
  record (and bumps it back to the full TTL), and anchoring the same
  `(seller, invoice_id)` again still fails with `AlreadyAnchored` — archival
  never reopens the slot. A client that submits without simulating, or a
  network before Protocol 23, needs a `RestoreFootprint` operation for the
  key (`DataKey::anchor(seller, invoice_id)`) first.
- **Invoice ids are not validated.** The empty id is accepted and is
  write-once like any other. Ids longer than **128 bytes** make the storage
  key exceed the network's 250-byte contract-data key limit: the invocation
  fails with `Error(Budget, ExceededLimit)` rather than an `AnchorError`, and
  nothing is committed. Quittance ids are 36-byte UUIDs.
- **Escrow tests are blocked on #1248.** The escrow parts of #1277
  (escrow state-machine model, amounts at the upper bound, a misbehaving
  token contract) need the `invoice_escrow` contract from #1248, which is not
  in this repository yet. The `StateMachine` harness in `tests/common` is
  ready for that test.

## Out of scope (this PR)

- Wiring into the Next.js or Express MVP demos.
- Deploying the contract to a network (the crate builds the `cdylib`; a
deployment is an operational step).
- Any change to PDF UI or other crates.

## License

MIT.
