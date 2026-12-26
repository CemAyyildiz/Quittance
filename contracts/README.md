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

## Contract crates

| Crate | Package | Use |
|---|---|---|
| [`invoice_escrow`](invoice_escrow/README.md) | `invoice-escrow` | Holds a token payment for an invoice key until release, refund, or reclaim; optional confirmation quorum gating. |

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
| `admin_control` | Shared two-step admin control rlib (init, require_admin, propose, accept, cancel_proposal, renounce) |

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

### Receipt anchor deployment

Install Stellar CLI 27.0.0, Rust 1.91.1 with the `wasm32v1-none` target
(Stellar CLI refuses the workspace's 1.91.0 pin for contract builds; set
`QUITTANCE_CONTRACT_TOOLCHAIN` to use another supported toolchain), Node and
jq. Run `npm ci --prefix backend` for the SDK used to read the instance
ledger. The deployment scripts build only the receipt anchor
(`quittance_receipt_hash`) from the workspace, using the shared
`contracts/Cargo.lock`; the other members are example contracts and
application-specific helpers.

```sh
scripts/contracts/build.sh
scripts/contracts/bindings.sh
QUITTANCE_DEPLOYER_IDENTITY=my-testnet-key scripts/contracts/deploy.sh testnet quittance_receipt_hash
scripts/contracts/verify.sh testnet quittance_receipt_hash
```

The deployer can be a Stellar CLI identity or a seed in the
`STELLAR_ACCOUNT` environment variable. Use a funded account on the
selected network. `scripts/contracts/config.json` holds the RPC defaults
and per-network constructor arguments. Set `STELLAR_RPC_URL` to use a
different RPC on the same network. For local verification, start a
Stellar Quickstart instance in local mode and use the `local` network argument.

The manifests in `deployments/` record the current contract and its
deployment history. Repeated deployment reuses an existing instance when the
Wasm and constructor settings match. Set `QUITTANCE_DEPLOYMENT_MANIFEST` to
use an alternate manifest in a temporary environment. The testnet entry in
`deployments/testnet.json` is written by
`scripts/contracts/deploy.sh testnet quittance_receipt_hash` and must be
redeployed for the seller-keyed `anchor(seller, invoice_id, digest)` contract
before it is used.

The applications do not read the manifests. The backend takes the contract ID
from `RECEIPT_ANCHOR_CONTRACT_ID` and returns it to the frontend with the
prepared anchor; the browser simulates and submits the call through
`NEXT_PUBLIC_SOROBAN_RPC_URL` (testnet default
`https://soroban-testnet.stellar.org`).

`.github/workflows/receipt-anchor.yml` checks that
`contracts/bindings/receipt-anchor.json` matches the interface of the
compiled Wasm, then deploys twice and verifies the contract on its own local
Quickstart container.
