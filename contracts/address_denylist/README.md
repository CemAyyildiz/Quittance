# address-denylist

Admin-managed denylist of Stellar addresses.

The constructor stores one admin. Only that admin can deny or allow an
address, and the call must be authorized. A denied address is blocked both as
an invoice issuer and as a payer. The admin cannot deny their own address.

This crate is part of the shared `contracts/` workspace and is not called by
the Quittance frontend or backend.

## Public API

```text
__constructor(env, admin: Address)
deny(env, admin: Address, who: Address)
allow(env, admin: Address, who: Address)
is_denied(env, who: Address) -> bool
role_allowed(env, who: Address, role: Role) -> bool
```

`Role` is `Issuer` or `Payer`. Both read the same list.

## Build and test

From the repository root:

```bash
cargo test --manifest-path contracts/address_denylist/Cargo.toml
cargo clippy --manifest-path contracts/address_denylist/Cargo.toml --all-targets -- -D warnings
```

A release build:

```bash
cargo build --release --manifest-path contracts/address_denylist/Cargo.toml
```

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
