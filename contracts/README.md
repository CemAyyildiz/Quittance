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
