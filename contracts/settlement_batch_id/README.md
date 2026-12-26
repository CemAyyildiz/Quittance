# settlement-batch-id

Groups multiple invoice keys under one settlement batch id, with a maximum batch size.

This crate is a self-contained Soroban primitive. A settlement run settles several invoices
together; this contract records which invoices belong to which batch and enforces the cap on
how many invoices a single batch may hold.

The crate is **not** wired into the frontend, backend, or any other contract in this repo. It
ships and is tested entirely on its own, matching how most existing crates under `contracts/`
are structured (standalone `Cargo.toml`, not a member of the root workspace). It shares the
32-byte invoice key definition with `contracts/invoice_key` and uses versioned storage keys
(`DataKey::BatchV2`, `DataKey::BatchCountV2`) so legacy Symbol-keyed entries cannot collide
with the new layout.

## What it does

| Function | Signature | Meaning |
|----------|-----------|---------|
| `start_batch` | `fn(Env, Vec<BytesN<32>>, u32) -> Result<Symbol, BatchError>` | Group invoice keys into a batch and return the batch id. |
| `batch_invoices` | `fn(Env, Symbol) -> Vec<BytesN<32>>` | Read the invoice keys grouped under a batch (empty when unknown). |
| `batch_size` | `fn(Env, Symbol) -> u32` | Read the invoice count of a batch (0 when unknown). |
| `is_in_batch` | `fn(Env, Symbol, BytesN<32>) -> bool` | Whether an invoice key is grouped under a batch. |
| `total_batches` | `fn(Env) -> u32` | How many distinct batches have been started. |

### Example

```rust
use settlement_batch_id::{SettlementBatchId, SettlementBatchIdClient};
use soroban_sdk::{vec, BytesN, Env};

let env = Env::default();
env.mock_all_auths();
let contract_id = env.register(SettlementBatchId, ());
let client = SettlementBatchIdClient::new(&env, &contract_id);

// 32-byte invoice keys come from contracts/invoice_key.
let first = BytesN::from_array(&env, &[0x11; 32]);
let second = BytesN::from_array(&env, &[0x22; 32]);
let invoices = vec![&env, first.clone(), second.clone()];
let batch_id = client.start_batch(&invoices, &5);

assert!(client.is_in_batch(&batch_id, &first));
assert_eq!(client.batch_size(&batch_id), 2);
```

## Rules

1. **Non-empty** — a batch groups at least one invoice.
2. **Bounded** — the batch may not hold more invoices than `max_size`.
3. **No duplicates** — an invoice id appears at most once in a batch.
4. **Bounded cap** — `max_size` is at least 1 and at most `MAX_BATCH_SIZE` (10).
5. **Valid identifiers** — invoice ids contain 1–32 ASCII letters, digits, or underscores.

## Batch ids

The batch id is derived from the batch contents, not from a counter:

1. The 32-byte invoice keys are sorted in ascending lexicographic order of their raw unsigned
   bytes (byte 0 first).
2. Each sorted key is written in full followed by a `|` separator, so key boundaries are
   unambiguous: `["A", "BC"]` and `["AB", "C"]` hash differently.
3. The joined bytes are hashed with SHA-256, and the first 16 hex characters of the digest are
   rendered as the id, prefixed with `B` — for example `B3f8a1c0d2e4b5a6`.

Two consequences follow:

- **Grouping is deterministic** — the same set of invoices always yields the same batch id.
- **Grouping is idempotent** — starting a batch that already exists returns the same id instead
  of creating a second copy, so a retried transaction cannot double-group invoices.

## Errors

| Variant | Code | Meaning |
|---------|------|---------|
| `BatchError::EmptyBatch` | `1` | A settlement batch must contain at least one invoice. |
| `BatchError::InvalidMaxSize` | `2` | Maximum batch size must be at least one. |
| `BatchError::MaxSizeTooLarge` | `3` | Maximum batch size exceeds the supported limit. |
| `BatchError::BatchTooLarge` | `4` | Batch contains more invoices than its maximum size. |
| `BatchError::DuplicateInvoice` | `5` | The same invoice id cannot appear twice in one batch. |
| `BatchError::InvalidInvoiceId` | `6` | Kept for the string-id layout; no longer returned, because invoices are fixed-width 32-byte keys. |

Each variant carries a stable `#[repr(u32)]` discriminant, and `message()` returns a stable
English description for off-chain tooling.

## Layout

```
src/lib.rs        contract entry points
src/batch.rs      validation, ordering, and deterministic batch-id derivation
src/storage.rs    instance-storage accessors
src/types.rs      storage keys, batch record, and error codes
tests/            happy path, edge/boundary, failure, and scenario suites
```

## Building and testing

This crate requires the [Soroban SDK](https://github.com/stellar/rs-soroban-sdk). Install Rust
from <https://rustup.rs> if missing, then:

```bash
cargo test --manifest-path contracts/settlement_batch_id/Cargo.toml
cargo clippy --manifest-path contracts/settlement_batch_id/Cargo.toml --all-targets -- -D warnings
```

The crate is listed in `contracts/Cargo.toml` and participates in the shared
workspace checks.

## License

MIT — see `LICENSE` at the repository root.

## Authorization and Storage

- `start_batch(seller, invoice_ids, max_size)` takes `seller: Address` and
  requires `seller.require_auth()`. Batches are scoped to the seller:
  `batch_invoices(seller, batch_id)`, `batch_size(seller, batch_id)`,
  `is_in_batch(seller, batch_id, invoice_id)` and
  `batch_seller(seller, batch_id)` all take the seller.
- The batch id derivation includes the seller address, so identical invoice
  key sets started by two different sellers produce different batch ids and do
  not collide.
- Each batch is stored in its own **persistent** entry
  `DataKey::Batch(seller, batch_id)` holding `Batch { seller, invoices,
  max_size }`, not in instance storage. `DataKey::BatchCount` remains in
  instance storage.
- Batch entries and the count extend TTL through
  `contracts/storage_ttl::bump_persistent` / `bump_instance` with
  `TTL_THRESHOLD = 30 * 17_280` (30 days) and `TTL_LEDGERS = 90 * 17_280`
  (90 days).
- Existing error discriminants (`EmptyBatch = 1` … `DuplicateInvoice = 5`) are
  unchanged. Negative tests in `tests/auth_ttl.rs` use explicit `MockAuth`
  entries and assert persistent TTL extension.
- Migration note: old batches stored globally under an instance key must be
  re-keyed per seller and batch id (the seller is part of the new key and id).
