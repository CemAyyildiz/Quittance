# Quittance contracts

Multi-crate [Cargo workspace][cargo-workspace] that owns the on-chain
Quittance contracts. The frontend (`frontend/`) and backend (`backend/`)
are separate projects and are not touched from this directory.

## Workspace members

These crates are listed in `contracts/Cargo.toml` and share a lockfile and
release profile:

| Crate | Purpose |
|---|---|
| `example` | Smoke-test crate so the workspace builds |
| `expiry_check` | Invoice expiry validation |
| `init_once` | One-shot contract initialization guard |
| `max_amount` | Upper-bound amount validation |
| `min_amount` | Lower-bound amount validation |

New Soroban contracts should be added as additional `[workspace] members` in
`contracts/Cargo.toml` and inherit shared metadata from `[workspace.package]`.

## Standalone helper crates

The remaining directories are standalone crates that each declare their own
`[workspace]` table. They are not workspace members but live under
`contracts/` for co-location. Many are dependency-free pure Rust helpers
that compile for both on-chain (Soroban) and off-chain (backend) use.

### Soroban contracts (deployed to chain)

| Crate | Description |
|---|---|
| `auth_one_address` | Minimal single-Address authorization demo |
| `memo_validator` | Validate Stellar text memos (max 28 bytes, printable ASCII) |
| `seller_bind` | Assert a provided seller address matches a stored binding |
| `payer_bind` | Validate an optional payer address against a bound address |
| `meta_info` | Expose contract `name()` and `version()` strings |
| `network_passphrase` | Expose Stellar testnet/public network passphrase constants |

### Pure Rust helpers (no soroban-sdk)

| Crate | Description |
|---|---|
| `amount_scale` | Convert between stroops (i128) and display units for 7-decimal assets |
| `asset_allowlist` | MVP allowlist check — returns true only for exact asset codes `XLM` or `USDC` |
| `fee_bps_clamp` | Clamp a basis-points value into the valid 0..=10000 range |
| `data_key_prefix` | Prefix instance/persistent storage keys to avoid upgrade collisions |
| `memo_collision` | Test-only in-memory guard that detects duplicate memo strings (process-local HashSet) |
| `paid_status` | Encode/decode invoice paid status enum (Pending, Paid, Expired, Cancelled) |
| `status_transitions` | Validate invoice status transitions for the Quittance protocol |
| `invoice_claim` | Domain-separated SHA-256 invoice claim hash (seller + amount + memo + expiry) |
| `proof_meta` | Pack/unpack proof metadata struct (amount, asset code, memo, tx hash bytes) |
| `invoice_key` | Shared 32-byte invoice key derivation (SHA-256 over domain, network id and UTF-8 invoice id) |

### Soroban SDK-dependent helpers (rlib)

| Crate | Description |
|---|---|
| `destination_guard` | Reject empty and wrong-length Stellar destination addresses |
| `event_invoice_created` | `invoice_created` event topic + data builder (symbol, invoice_id, seller, payer; amount, asset, created_at) |
| `tx_hash_validate` | Validate 64-char hex transaction hashes |
| `storage_ttl` | Wrap `extend_ttl` bump for instance/persistent/temporary data keys |
| `event_invoice_paid` | Invoice-paid event topic and data builder |
| `error_codes` | Shared Soroban contract error codes with stable numeric values |
| `usdc_testnet_issuer` | USDC testnet issuer address constant |
| `quittance_receipt_hash` | Receipt hash helper for Quittance payments |

## Invoice key derivation

The shared rlib crate `contracts/invoice_key` (package `quittance-invoice-key`)
defines one on-chain identity for an invoice: a 32-byte key computed as

```text
SHA256(
    u32_be(len(DOMAIN))     || DOMAIN bytes ||
    u32_be(len(network_id)) || network_id UTF-8 ||
    u32_be(len(invoice_id)) || invoice_id UTF-8
)
```

- `DOMAIN` is `Quittance/InvoiceKey/v1`.
- `network_id` is the canonical Stellar network passphrase (testnet:
  `Test SDF Network ; September 2015`; public:
  `Public Global Stellar Network ; September 2015`), so the same invoice id on
testnet and public yields different keys.
- `invoice_id` is the exact UTF-8 invoice id string. No case folding or
  normalisation is applied, so upper-case and lower-case UUID text hash
differently; non-UUID ids from imported backups are accepted as raw UTF-8.

On-chain callers use `invoice_key_from_env!` (expands with the caller's
`soroban-sdk` version, so SDK 25 and SDK 27 crates compile against the shared
crate) or `InvoiceKey::derive` for pure Rust. The TypeScript mirrors
`backend/src/utils/invoice-key.ts` and `frontend/lib/invoiceKey.ts` produce the
same bytes and all implementations are checked against the shared fixture
`contracts/invoice_key/fixtures/invoice_key_vectors.tsv`.

Crates using the shared key:

| Crate | Use |
|---|---|
| `dispute_flag` | `PaymentV2(BytesN<32>)` storage keys and public API |
| `invoice_status_history` | `HistoryV2(BytesN<32>)` storage keys and public API |
| `issuer_rotation` | `IssuerV2` / `RotatedV2` storage keys and public API |
| `settlement_batch_id` | batch invoices are `BytesN<32>` keys, sorted lexicographically by raw unsigned byte order |
| `payer_allowlist_per_invoice` | `AllowlistV2(BytesN<32>)` storage keys and public API |
| `quittance_receipt_hash` | anchor accepts the key alongside the id string, keys storage by `AnchorV2(BytesN<32>)` and emits the key as a fixed-width event topic |

Each migrated crate keeps the legacy storage-key enum variant beside the new
`V2` variant so old Symbol/String-keyed layouts cannot collide with the new
keys. The backend invoice DTO exposes `invoiceKey` (hex) for every invoice.
`invoice_id_format_validator` only validates the fixed display format
(`INV<10 digits><2 digit checksum>`); it does not define the on-chain identity
and does not use `invoice_key`.

## Prerequisites

- [Rust toolchain][rust] (stable)
- `cargo` on `PATH`

## Run locally

Workspace crates:

```bash
cd contracts
make test          # equivalent to: cargo test --workspace
```

Direct equivalents (no make):

```bash
cd contracts
cargo build  --workspace
cargo check  --workspace --all-targets
cargo test   --workspace
cargo fmt    --all -- --check
```

To target a single workspace member:

```bash
cargo test -p expiry_check
```

Standalone helper crates can be tested individually from their own
directories (they are not part of the workspace):

```bash
cd contracts/amount_scale && cargo test
cd contracts/paid_status && cargo test
cd contracts/invoice_claim && cargo test
```

## Continuous integration

`.github/workflows/contracts.yml` runs workspace tests on every push or
pull request that changes files under `contracts/**` (or the workflow file
itself). The workflow is path-filtered so PRs that only touch `frontend/`,
`backend/`, `db/`, or the deploy docs do not trigger it and cannot fail it.

[cargo-workspace]: https://doc.rust-lang.org/book/ch14-03-cargo-workspaces.html
[rust]: https://www.rust-lang.org/tools/install
