# admin_control

Shared Soroban rlib implementing two-step admin control with namespaced
instance keys, actor-named events, TTL extension and permanent renunciation
(issue #1256).

All adopting contracts (`seller_kyc_flag`, `seller_suspension_flag`,
`invoice_status_history`, `fee_tier_lookup`, `address_denylist`,
`invoice_total_cap`) expose the same admin surface and delegate to this crate.

## Public API

| Function | Signature | Auth | Behaviour |
|---|---|---|---|
| `init` | `fn(&Env, &Address) -> Result<(), AdminError>` | none (constructor) | Installs the admin once. Fails with `AlreadyInitialized` if the admin slot exists (including after renunciation). |
| `admin` | `fn(&Env) -> Result<Address, AdminError>` | none | Returns the current admin; `NotInitialized` before init, `AdminRenounced` after renunciation. |
| `require_admin` | `fn(&Env) -> Result<Address, AdminError>` | current admin | Returns the admin after `require_auth`. Privileged writes call this. |
| `pending_admin` | `fn(&Env) -> Option<Address>` | none | Current pending proposal, if any. |
| `propose` | `fn(&Env, &Address) -> Result<(), AdminError>` | current admin | Proposes a new admin. Rejects the current admin (`SameAdmin`). A new proposal replaces any older one. |
| `accept` | `fn(&Env) -> Result<(), AdminError>` | pending admin | Completes the transfer; the pending admin becomes admin and the proposal is cleared. |
| `cancel_proposal` | `fn(&Env) -> Result<(), AdminError>` | current admin | Clears the pending proposal. |
| `renounce` | `fn(&Env, bool) -> Result<(), AdminError>` | current admin | Requires `confirm == true` (`ConfirmationRequired` otherwise). Permanently clears the admin slot and any pending proposal. |

Adopting contracts expose the camel-free Soroban method names `admin`,
`pending_admin`, `propose_admin`, `accept_admin`, `cancel_admin_proposal` and
`renounce_admin`. Their privileged write entry points take no explicit admin
argument: the stored admin is authorized internally.

## Errors (`AdminError`)

| Variant | Code | Meaning |
|---|---|---|
| `NotInitialized` | 1 | Contract has no admin slot. |
| `AlreadyInitialized` | 2 | `init` called twice. |
| `NoPendingAdmin` | 3 | `accept`/`cancel_proposal` without a pending proposal. |
| `SameAdmin` | 4 | Proposal targets the current admin. |
| `ConfirmationRequired` | 5 | `renounce(false)`. |
| `AdminRenounced` | 6 | Admin renounced; privileged operations are permanently disabled. |

## Storage keys

Instance storage only, built with `contracts/data_key_prefix::prefixed`:

| Key | Namespace passed to `prefixed` | Value |
|---|---|---|
| `prefixed("v1:admin")` | `v1:admin` | `Option<Address>` wrapped in one slot: outer `Some` means initialized; inner `Some(admin)` is the active admin, inner `None` records permanent renunciation. Outer `None` means never initialized. |
| `prefixed("v1:pending_admin")` | `v1:pending_admin` | `Option<Address>` pending admin proposal. |

The admin slot is written on `init`, `accept` and `renounce`; the pending slot
is written on `propose`, `accept`, `cancel_proposal` and `renounce`.
`renounce` clears the pending proposal in the same call. Because renunciation
keeps the outer slot present, a later `init` is rejected: renunciation is
permanent.

Instance TTL is extended with `storage_ttl::bump_instance` using
`TTL_THRESHOLD = 30 * 17_280` (30 days) and `TTL_LEDGERS = 90 * 17_280`
(90 days) on reads and writes in this crate.
Adopting contracts also bump instance TTL on privileged writes.

## Events

Every transition publishes a `#[contractevent]` whose topic names the actor:

| Event | Actor field | Other fields |
|---|---|---|
| `AdminInitializedEvent` | `actor` (admin) | — |
| `AdminProposedEvent` | `actor` (current admin) | `new_admin` |
| `AdminAcceptedEvent` | `actor` (new admin) | `previous_admin` |
| `AdminProposalCancelledEvent` | `actor` (current admin) | `pending_admin` |
| `AdminRenouncedEvent` | `actor` (renouncing admin) | — |

## Edge cases

- **Accept after transfer**: the old admin loses `require_admin`; only the new
  admin can propose, cancel or renounce.
- **Contract-address admin**: the admin is an `Address`, so another contract
  id is valid and auth is checked against that address.
- **Renounce while a proposal is pending**: the proposal is cleared at the
  same time and `pending_admin()` becomes `None`.
- **Renounce with `confirm = false`**: rejected, state unchanged.
- **Propose same admin**: rejected with `SameAdmin`.

## Legacy storage migration notes

Before #1256, adopting contracts stored their administrator under each
contract's own keys (for example an un-namespaced `DataKey::Admin` instance
entry), and privileged entry points took an `admin` argument. After upgrading:

1. The new code reads only `prefixed("v1:admin")` and
   `prefixed("v1:pending_admin")`. An existing deployment's old admin key is
   not read automatically. Migrate by copying the old admin address into the
   namespaced `v1:admin` slot during the upgrade (an admin-authorized migration
   entry point or a one-time upgrade transaction), then optionally remove the
   old key.
2. Callers must stop passing `admin` to privileged functions. The affected
   entry points are `fee_tier_lookup::set_tier`/`set_tiers`,
   `address_denylist::deny`/`allow` and `invoice_total_cap::set_cap`; the admin
   address is now read from shared storage and must authorize implicitly.
3. New deployments initialize through the constructor, which calls
   `admin_control::init`. Do not call `init` on a migrated contract after
   writing the admin slot — it returns `AlreadyInitialized`.
4. Error handling: adopting crates append an `AdminRenounced` variant where
   their local error enum is returned (`TierError::AdminRenounced = 5`,
   `invoice_status_history::Error::AdminRenounced = 3`,
   `CapError::AdminRenounced = 8`). Existing discriminants are unchanged.
5. Pending proposals from an old implementation cannot be migrated as a
   transferable proposal; cancel or ignore them and start a fresh two-step
   transfer after the admin slot is populated.

## Build and test

```bash
cd contracts/admin_control
cargo test
cargo fmt -- --check
cargo clippy --all-targets -- -D warnings
```
