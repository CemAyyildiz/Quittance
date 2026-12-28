# quittance-receipt-hash

Domain-separated SHA-256 receipt hash for Quittance payment proofs on Stellar.

This crate computes a stable, collision-resistant 32-byte hash over the on-chain
fields of a confirmed Stellar payment. The same input bytes always produce the
same hash; using two different domain separators for the same payment produces
two different hashes. The encoding is documented in detail so that a Soroban
contract can recompute the same hash on-chain.

The crate also ships the `QuittanceAnchor` Soroban contract, which stores that
digest together with the invoice id, one persistent ledger entry per
`(seller, invoice_id)`, and emits a typed `anchored` event for each write (see
[On-chain anchoring](#on-chain-anchoring)).

The backend and frontend use this contract for both digest-only anchoring and
fields-based anchoring, and for Merkle batch anchoring.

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
anchor_receipt(env, seller: Address, fields: ReceiptProofFields,
               expected_digest: Option<BytesN<32>>) -> Result<BytesN<32>, AnchorError>
anchor_batch(env, seller: Address, root: BytesN<32>, leaf_count: u32) -> Result<(), AnchorError>
get_anchor(env, seller: Address, invoice_id: String) -> Option<ReceiptAnchor>
get_batch(env, seller: Address, root: BytesN<32>) -> Option<BatchAnchor>
verify_inclusion(env, seller: Address, root: BytesN<32>, leaf: BytesN<32>,
                 proof: Vec<BytesN<32>>, index: u32) -> Result<bool, AnchorError>
get_legacy_anchor(env, invoice_id: String) -> Option<ReceiptAnchor>

// administration and lifecycle
__constructor(env, admin: Address)
config(env) -> ContractConfig
version(env) -> ContractVersion
propose_admin / accept_admin / cancel_admin_proposal
pause / unpause / set_policy(Option<Address>)
upgrade(new_wasm_hash) / record_wasm_hash(new_wasm_hash)
migrate(limit: u32, mappings: Vec<MigrationEntry>) -> MigrationStatus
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

### Events

The `anchor` call publishes a typed `anchored` event, following the topic
convention of `contracts/event_invoice_*`: `(event name, seller, invoice_id)`
as topics and a two-field tuple as data.

| Event | Topics | Data |
|-------|--------|------|
| `anchored` | `Symbol("anchored")`, `seller: Address`, `invoice_id: String` | `(digest: BytesN<32>, ledger: u32)` |

The payloads are typed as `AnchoredEvent`. XDR example for one `anchored` event
(base64 `ScVal`, test seller and sample digest, ledger 12345):

```text
topic[0] Symbol("anchored")      AAAADwAAAAhhbmNob3JlZA==
topic[1] Address(GAAAA...WHF)    AAAAEgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
topic[2] String("11111111-...")  AAAADgAAACQxMTExMTExMS0xMTExLTExMTEtMTExMS0xMTExMTExMTExMTE=
data     (digest, 12345u32)     AAAAEAAAAAEAAAACAAAADQAAACBF0Woj5LlJLM0tNpUQlDmAZNtIjoBNLpdfAiLE/d6OMQAAAAMAADA5
```

### Backend indexing

`backend/src/services/contract-event-indexer.ts` pages events for the
configured `RECEIPT_ANCHOR_CONTRACT_ID` through Soroban RPC and applies each
`anchored` event:

- it matches an invoice by id **and** seller, requires `PAID`, and calls
  `invoiceMemoryService.anchorProof` only when the claimed digest equals the
  canonical digest; already-recorded anchors are idempotent no-ops, so the
  explicit record route stays the fast path;
- a differing digest is stored as an anchor mismatch finding and never written
  to the invoice;
- the cursor lives in the `event_cursors` table (memory and Postgres) and moves
  only after the whole batch is applied;
- a cursor older than the RPC retention window resumes from the oldest
  available ledger and records the gap;
- the interval job never overlaps itself and is disabled when no contract id is
  configured.

The backend still recomputes the digest and checks the paid invoice before the
wallet is asked to sign; the payer's proof page is unaffected.

## Deployment

The constructor takes the administrator: `__constructor(admin: Address)`. A
deployment without an `admin` argument fails.

- `scripts/contracts/deploy.sh` passes the constructor arguments from
  `scripts/contracts/config.json`. The default there is
  `"admin": "@deployer"`, which makes the deploying account the administrator;
  put an explicit `G...`/`C...` address in the config to use another one.
  Administration can be handed over later with `propose_admin` /
  `accept_admin`.
- A contract deployed from an earlier version of this crate has no
  administrator and no `upgrade` entry point, so it **cannot be upgraded to
  this version**. Moving to this version means deploying a new contract (new
  contract id) and pointing `RECEIPT_ANCHOR_CONTRACT_ID` at it; anchors on
  the old contract stay readable there but are not copied. The
  `upgrade`/`migrate` path below applies only to contracts that already have
  an administrator.

## Administration, pause and seller policy

Deployment order matters: deploy the policy contract first, then the anchor
contract with its administrator.

```bash
# 1. Policy (optional but must exist before set_policy points at it)
stellar contract deploy --wasm seller_suspension_flag.wasm \
  --source ADMIN --network testnet -- --admin <ADMIN>

# 2. Anchor
stellar contract deploy --wasm quittance_receipt_hash.wasm \
  --source ADMIN --network testnet -- --admin <ADMIN>

# 3. Point the anchor at the policy (omit for no policy)
stellar contract invoke --id <ANCHOR> --source ADMIN --network testnet -- \
  set_policy --policy <POLICY>
```

`__constructor(admin)` stores the initial administrator. Every administrative
entry point requires that address's authorization. Transfer is two-step:

- `propose_admin(new)` records `pending_admin` (proposing the current admin
  clears the pending proposal and emits the change);
- `accept_admin()` requires authorization from the proposed address;
- `cancel_admin_proposal()` requires the current administrator and clears it.

A stale proposal cannot be accepted after a newer proposal replaces it: only
the currently recorded `pending_admin` can accept.

`pause()` / `unpause()` require the administrator. They are idempotent but
still require authorization. While paused, `anchor`, `anchor_receipt` and
`anchor_batch` fail with `Paused`; reads (`get_anchor`, `get_batch`,
`get_legacy_anchor`, `verify_inclusion`, `config`, `version`) and TTL extension
keep working. No alternate write path bypasses the pause check.

`set_policy(Option<Address>)` configures an optional seller policy. Before any
anchor write the contract calls `is_allowed(seller)` on that address and
rejects a false result with `SellerNotAllowed`. A trap, missing entry point,
archived or otherwise unavailable policy fails closed with
`PolicyUnavailable`. `seller_suspension_flag.is_allowed` is the intended
interface; `address_denylist.is_denied` is a different contract and is not
used here. With no policy configured, writes proceed as before.

`config()` returns administrator, pending administrator, paused flag and
policy address in one read. Every administrative action publishes an event:
`admin` for proposals/acceptance/cancellation, `pause` for both pause and
unpause (the data carries the new flag), `policy` for policy changes and
`wasm` for a recorded WASM hash. `upgrade` publishes `upgrade` with
`(old_hash, new_hash)`.

New error variants are appended, never renumbered:

| Code | Error |
|------|-------|
| 1 | `InvoiceNotPaid` |
| 2 | `AlreadyAnchored` |
| 3 | `DigestMismatch` |
| 4 | `InvalidDigest` |
| 5 | `Paused` |
| 6 | `SellerNotAllowed` |
| 7 | `NotInitialized` |
| 8 | `NoPendingAdmin` |
| 9 | `PolicyUnavailable` |
| 10 | `MigrationInProgress` |
| 11 | `MigrationConflict` |
| 12 | `InvalidMigrationPlan` |
| 13 | `MigrationPlanLocked` |
| 14 | `InvalidWasmHash` |
| 15 | `WasmHashAlreadyRecorded` |
| 16 | `BatchAlreadyAnchored` |
| 17 | `InvalidLeafCount` |
| 18 | `ProofTooLong` |
| 19 | `FieldTooLong` |
| 20 | `SellerMismatch` |
| 21 | `NetworkMismatch` |
| 22 | `MissingInvoiceId` |
| 23 | `InvalidInvoiceId` |

A missing or unauthorized administrator fails at the host's `require_auth`
check, not with an `AnchorError` variant.

## Upgradeability and versioned storage

`version()` returns `{ code, schema }`:

- `code` is the crate version (`0.2.0`);
- `schema` is the storage layout: `0` = legacy instance layout,
  `1` = migration in progress, `2` = seller-scoped persistent layout
  (`SCHEMA_VERSION_LEGACY`, `SCHEMA_VERSION_MIGRATING`,
  `SCHEMA_VERSION_CURRENT`).

New deployments start at schema `2`. A deployment upgraded from the legacy
layout has no `SCHEMA` entry and is read as `0`; it cannot accept new anchors
until migration completes.

`upgrade(new_wasm_hash)` requires the administrator and a non-zero hash that
was already uploaded to the ledger. It publishes `upgrade(old, new)` and then
calls `env.deployer().update_current_contract_wasm(new_wasm_hash)`. The old
hash comes from `record_wasm_hash`, which the administrator may call once after
the first deployment; when it was never recorded the event carries a zero hash.

### Batched, resumable migration

Legacy anchors live in instance storage under `DataKey::Anchor(String)` and
carry no seller. `migrate(limit, mappings)`:

1. requires the administrator;
2. on the first call, stores and validates the mapping list (invoice ids must
   be non-empty, at most 128 bytes, and unique; sellers are never guessed);
3. moves at most `limit` legacy entries into the seller-scoped persistent
   layout, removing each legacy key only after a successful write;
4. returns `{ migrated, remaining, schema_version }`;
5. bumps `SCHEMA` to `2` only when the cursor reaches the number of plan
   entries.

Repeated calls resume from the cursor; `limit = 0` changes nothing; calling
after completion is safe. If an existing persistent anchor already holds a
different digest, the entry is not overwritten and the call returns
`MigrationConflict`. Unmatched legacy entries stay readable through
`get_legacy_anchor` and through `get_anchor`'s legacy fallback. `get_anchor`
checks the persistent layout first and never returns a different digest for
the same invoice. While schema is `0` or `1`, writes fail with
`MigrationInProgress`.

The plan is locked once the cursor advances: a second non-empty mapping list is
rejected with `MigrationPlanLocked`. Finish with an empty list.

### Upgrade runbook

```bash
# Build the new contract.
(cd contracts && cargo build --release --target wasm32v1-none \
  -p quittance-receipt-hash)

# Upload and upgrade (administrator source).
stellar contract upload --wasm \
  contracts/target/wasm32v1-none/release/quittance_receipt_hash.wasm \
  --source ADMIN --network testnet
stellar contract invoke --id <ANCHOR> --source ADMIN --network testnet -- \
  upgrade --new_wasm_hash <NEW_WASM_HASH>

# Confirm the schema and admin.
stellar contract invoke --id <ANCHOR> --network testnet -- version
stellar contract invoke --id <ANCHOR> --network testnet -- config

# Supply the legacy invoice -> seller mapping and migrate in batches.
stellar contract invoke --id <ANCHOR> --source ADMIN --network testnet -- \
  migrate --limit 25 --mappings \
  '[{"invoice_id":"11111111-1111-1111-1111-111111111111","seller":"G..."}]'

# Repeat with an empty list until remaining reaches 0 and schema is 2.
stellar contract invoke --id <ANCHOR> --source ADMIN --network testnet -- \
  migrate --limit 25 --mappings '[]'
```

Verify completion with `version` (schema `2`) and `migrate(0, [])` (remaining
`0`). During a partial migration, reads work, writes fail, and a second
non-empty plan is rejected.

### Failure and recovery limits

- The upgrade is irreversible in the sense that `update_current_contract_wasm`
  replaces the code immediately; rolling back means uploading and upgrading to
  a previously built WASM. Storage is **not** transformed back.
- A migration is resumable, not transactional. If it stops halfway, processed
  entries are persistent, unprocessed entries are still legacy, and the schema
  stays `1`. Re-running with the same plan resumes safely.
- If the new WASM has no `migrate` entry point, the invocation fails and the
  contract stays on the old code only if the upgrade itself failed. Once an
  incompatible WASM is live, legacy entries are still readable through the
  legacy fallback, but writes stay blocked with `MigrationInProgress`. Recovery
  is to deploy a compatible WASM; a partially written storage transformation
  cannot be assumed reversible.
- Do not claim a failed migration can always be reversed: removing a legacy key
  after writing the persistent record is irreversible.

## Canonical receipt digest on chain

`anchor_receipt(seller, fields, expected_digest)` recomputes the digest from
the submitted fields using the same encoding as `src/encoding.rs`, hashes it
with `env.crypto().sha256`, and stores it under `(seller, invoice_id)`.

`ReceiptProofFields` (contract type) contains:

`network_passphrase`, `tx_hash` (`BytesN<32>`), `ledger` (`u32`), `seller`,
`payer`, `amount_stroops` (`i64`), `asset_code`, `asset_issuer`
(`Option<String>`), `memo` (`Option<String>`), `invoice_id`
(`Option<String>`).

Validation:

- every string is bounded (256 bytes; invoice id 128 bytes) before hashing;
- `fields.seller` must equal the authorizing seller's canonical string form
  (`SellerMismatch`);
- the passphrase must match the current ledger's network id
  (`NetworkMismatch`), compared as `sha256(passphrase)`;
- a missing invoice id is `MissingInvoiceId`; an over-long one is
  `InvalidInvoiceId`;
- an optional `expected_digest` that differs is `DigestMismatch`;
- native XLM uses `asset_issuer = None` (encoded `0x00`); an empty issuer is a
  different, present value;
- an absent memo (`None`, `0x00`) differs from a present empty memo
  (`Some("")`, `0x01 || 0`);
- `i64::MIN` and `i64::MAX` amounts are supported.

`compute_receipt_digest(fields)` exposes the same computation without a write.
The pinned sample still hashes to
`45d16a23e4b9492ccd2d36951094398064db488e804d2e975f0222c4fdde8e31`, and the
backend `computeReceiptDigest` asserts the same vector.

### Measured cost

`tests/receipt.rs::anchor_receipt_resource_cost_is_measurable` measures
`env.cost_estimate().resources()` after a successful native-registered
`anchor_receipt` (soroban-sdk 25.3.1, Rust 1.91.0, test host, no Wasm VM):

```
instructions=121393 mem_bytes=11746 disk_read_entries=0
memory_read_entries=5 write_entries=2 disk_read_bytes=0 write_bytes=372
```

The figures are printed by the test rather than estimated. They cover host
work for the contract call (storage, crypto and event), not ledger fees.

## Merkle batch anchoring

`anchor_batch(seller, root, leaf_count)` stores one write-once persistent entry
per `(seller, root)` with the ledger and leaf count, extends TTL like an
individual anchor, publishes a `batch` event, and honors pause and seller
policy. `leaf_count` must be positive. Two sellers may anchor the same root
independently; the same seller cannot anchor it twice
(`BatchAlreadyAnchored`).

`verify_inclusion(seller, root, leaf, proof, index)` recomputes:

```
leafHash  = SHA256(0x00 || leaf)
nodeHash  = SHA256(0x01 || left || right)
```

Leaves are ordered by the backend (raw 32-byte ascending, the same ordering
convention as `settlement_batch_id`). Adjacent nodes are paired; an odd last
node is duplicated and hashed with itself. A proof is the sibling list from the
leaf level up to the level below the root; the index selects left/right at each
step. Distinct `0x00`/`0x01` prefixes prevent an internal node value from being
accepted as a leaf. Proof length is bounded by `MAX_PROOF_LEN` (32) and an
over-long proof is `ProofTooLong`; verification is read-only and returns
`false` for a wrong root, leaf, index, proof or an unknown batch.

`docs/PROOF_FIELDS.md` documents the format with an independently verifiable
example. Shared reference vectors for 1, 2, 3, 7 and 64 leaves (and duplicate
digests) live in `testdata/merkle-vectors.json` and are used by both
`tests/batch.rs` and `backend/tests/merkle-anchor.test.ts`.

## Tests

```bash
cargo test                      # everything below, on stable
cargo fmt -- --check
cargo clippy --all-targets -- -D warnings
```

| File | What it checks |
|------|----------------|
| `tests/stability.rs`, `domain_separation.rs`, `field_changes.rs`, `edge_cases.rs` | Hash stability, domain separation, field independence, optional-field edge cases. |
| `src/anchor.rs` (unit) | Basic anchor/read flow, persistent (not instance) storage, a second seller cannot block an invoice id, exact `anchored` event topics and data. |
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
