# Seller suspension flag

A standalone Soroban contract for an administrator to suspend or reinstate
seller addresses. Invoice-creation code can consult `is_suspended` or
`is_allowed` before accepting an action.

The primitive is intentionally isolated from Quittance's invoice flow, but is
a member of the shared `contracts/` workspace.

## Public API

```rust
__constructor(admin: Address)
suspend(seller: Address)
reinstate(seller: Address)
is_suspended(seller: Address) -> bool
is_allowed(seller: Address) -> bool
admin() -> Address
```

The constructor fixes the administrator for the contract instance. Both
mutating operations require that administrator's authorization. Repeating
either operation is safe and idempotent. Unknown sellers are allowed by
default.

## Example

```rust
use seller_suspension_flag::{SellerSuspensionFlag, SellerSuspensionFlagClient};
use soroban_sdk::{testutils::Address as _, Address, Env};

let env = Env::default();
env.mock_all_auths();
let admin = Address::generate(&env);
let seller = Address::generate(&env);
let id = env.register(SellerSuspensionFlag, (admin.clone(),));
let client = SellerSuspensionFlagClient::new(&env, &id);

client.suspend(&seller);
assert!(client.is_suspended(&seller));
client.reinstate(&seller);
assert!(client.is_allowed(&seller));
```

## Build and test

From the repository root:

```bash
cargo build --manifest-path contracts/seller_suspension_flag/Cargo.toml
cargo test --manifest-path contracts/seller_suspension_flag/Cargo.toml
cargo clippy --manifest-path contracts/seller_suspension_flag/Cargo.toml --all-targets -- -D warnings
```

Separate integration suites cover the happy path, boundary/idempotency cases,
authorization failures, and seller isolation.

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
