# Quittance contracts

The Rust crates in this directory are maintained in one Cargo workspace.
Every crate directory containing a `Cargo.toml` is a workspace member; package
metadata, the Soroban SDK version, and the lockfile are shared from
`contracts/Cargo.toml`. The SDK is pinned to `25.3.1` so contract and helper
crates use compatible Soroban types and protocol APIs.

The workspace includes deployable contracts and `rlib`-only libraries. All
members are formatted, linted, and tested together. Only members whose library
target includes `cdylib` are built as WebAssembly contracts; `rlib`-only
helpers are deliberately excluded from that build.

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

Each migrated crate keeps the legacy storage-key enum variant beside the new
`V2` variant so old Symbol/String-keyed layouts cannot collide with the new
keys. The backend invoice DTO exposes `invoiceKey` (hex) for every invoice.
The receipt anchor in `quittance_receipt_hash` is not migrated: it is keyed by
`(seller, invoice_id)` so each seller has its own anchor namespace, and it
keeps the `anchor(seller, invoice_id, digest)` signature.
`invoice_id_format_validator` only validates the fixed display format
(`INV<10 digits><2 digit checksum>`); it does not define the on-chain identity
and does not use `invoice_key`.

## Prerequisites

Install Rust with `rustup`. The `rust-toolchain.toml` in this directory pins
the compiler and installs the `wasm32v1-none` target and the
`rustfmt` and `clippy` components.

## Run locally

Run these commands from `contracts/`:

```bash
make fmt            # cargo fmt --all -- --check
make clippy         # cargo clippy --workspace --all-targets -- -D warnings
make test           # cargo test --workspace
make wasm           # release-build cdylib members and enforce the size budget
```

Other useful targets:

```bash
make build          # cargo build --workspace
make check          # cargo check --workspace --all-targets
make clean          # cargo clean
```

To run one crate's tests, use its Cargo package name, for example:

```bash
cargo test -p quittance-expiry-check
```

The WebAssembly size limit is recorded in `wasm-size-budget.json`. The `wasm`
target prints each generated artifact's size and fails if any contract exceeds
that budget.

## Continuous integration

`.github/workflows/contracts.yml` runs for changes under `contracts/**` and
for changes to the workflow itself. It checks formatting and clippy across the
whole workspace, shards tests across four jobs, and builds and size-checks all
`cdylib` members for WebAssembly. Cargo registry and build artifacts are
cached, and each job has a timeout.
