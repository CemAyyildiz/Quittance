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

### Receipt anchor deployment

Install Stellar CLI 27.0.0, Rust's `wasm32v1-none` target, Node and jq. Run
`npm ci --prefix backend` for the SDK used to read the instance ledger.
The deployment scripts build only the receipt anchor because the other
crates are example contracts and application-specific helpers.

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

The manifest records the current contract and its deployment history.
Repeated deployment reuses an existing instance when the Wasm and
constructor settings match. Set `QUITTANCE_DEPLOYMENT_MANIFEST` to use an
alternate manifest in a temporary environment. The frontend and backend
use the configured network's committed contract ID. Use
`NEXT_PUBLIC_RECEIPT_ANCHOR_CONTRACT_ID` and `RECEIPT_ANCHOR_CONTRACT_ID`
to override it. `NEXT_PUBLIC_STELLAR_RPC_URL` sets a custom browser RPC.

CI checks the binding derived from the compiled Wasm and deploys to its
own local Quickstart container.
