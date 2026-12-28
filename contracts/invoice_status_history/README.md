# invoice-status-history

Standalone Soroban contract that stores an append-only audit trail of invoice
status changes. It is not connected to the Quittance frontend, backend, or
other contracts.

## What it does

Each invoice is addressed by its 32-byte invoice key from
`contracts/invoice_key` and has an independent, ordered history of
`Transition` records containing `from: Status`, `to: Status`, and `at: u64`.
`Status` has `Pending`, `Paid`, `Expired`, and `Cancelled` variants. `at` is
the ledger close timestamp in Unix seconds, read inside the contract; callers
cannot supply it. Storage uses the versioned `DataKey::HistoryV2(BytesN<32>)`
key; the legacy `History(Symbol)` variant stays in the enum so old and new
layouts cannot collide.

The administrator is fixed when the contract is deployed. Only that address
may append. Entries must change status, and each new `from` must equal the
previous entry's `to`. The first entry may start at any status. This is an
audit log, so it does not decide which lifecycle transitions are valid for an
invoice; the authorized caller makes that decision.

## Public API

```rust
__constructor(env: Env, admin: Address)
append(env: Env, invoice_key: BytesN<32>, from: Status, to: Status) -> Result<(), Error>
history_of(env: Env, invoice_key: BytesN<32>) -> Vec<Transition>
```

`append` returns `UnchangedStatus` or `DisconnectedTransition` for invalid
entries; missing administrator authorization fails the invocation. `history_of`
is public and returns an empty vector for an invoice with no entries. There is
no update or delete method. Histories live in persistent Soroban storage, with
their TTL extended on use. Like all Soroban storage, an inactive history can
become archived and must be restored to read it; this contract does not promise
permanent availability without storage maintenance.

## Build and test

From the repository root:

```sh
cargo build --manifest-path contracts/invoice_status_history/Cargo.toml
cargo test --manifest-path contracts/invoice_status_history/Cargo.toml
cargo clippy --manifest-path contracts/invoice_status_history/Cargo.toml --all-targets -- -D warnings
```

The four test modules cover ordered appends, empty and maximum-length invoice
IDs, rejected transitions and missing authorization, histories interleaved
across invoices, and case-sensitive invoice-key isolation. This crate has its own Cargo workspace and is not a member of
`contracts/Cargo.toml`.

## Out of scope

Deployment, cross-contract calls, and integration with the invoice/payment
flow are separate work.

## License

MIT.

## Admin control and migration

This contract adopts the shared `contracts/admin_control` rlib (issue #1256)
and exposes the identical admin surface:

```text
admin() -> Result<Address, AdminError>
pending_admin() -> Option<Address>
propose_admin(new_admin: Address) -> Result<(), AdminError>
accept_admin() -> Result<(), AdminError>
cancel_admin_proposal() -> Result<(), AdminError>
renounce_admin(confirm: bool) -> Result<(), AdminError>
```

- The constructor calls `admin_control::init`. The admin and pending admin live
  in namespaced instance keys `prefixed("v1:admin")` and
  `prefixed("v1:pending_admin")` (see `contracts/admin_control/README.md`).
- Privileged writes call `admin_control::require_admin`, which requires the
  stored admin's authorization and extends the instance TTL. No privileged
  entry point accepts an explicit admin argument.
- Every admin transition publishes an actor-named event defined by
  `admin_control`; TTL is extended on privileged writes with
  `contracts/storage_ttl` (`TTL_THRESHOLD = 30 * 17_280` = 30 days,
  `TTL_LEDGERS = 90 * 17_280` = 90 days).
- Edge-case tests cover accept-after-transfer, a contract-address admin,
  renounce with a pending proposal, and confirmation-required renunciation.
- Legacy migration note: these contracts previously stored their admin under
  the crate's own storage key. On upgrade, copy the existing admin into the
  namespaced `v1:admin` instance slot before enabling the new code, then drop
  the old key; do not call `init` on a migrated contract. Callers must remove
  the old explicit `admin` argument where applicable. Pending old proposals are
  not migrated; start a fresh two-step transfer after migration. See
  `contracts/admin_control/README.md` for the full migration steps.
