# confirmation-quorum

A standalone Soroban contract for an N-of-M action confirmation quorum.

A payment action is only considered *confirmed* once a quorum of the configured
observer addresses has confirmed the exact action descriptor. The observer set
(**M**) and the threshold (**N**) are stored on chain at initialization and can
be changed by the administrator afterwards.

This crate is **not** wired into the frontend, the backend or any other contract
in this repository. It ships and is tested entirely on its own. It is used as
an optional dependency by `invoice_escrow`.

## The concept

- **Observer (M)** - an address in the configured observer set. Only an
  observer can confirm an action, and only for itself: the confirming observer
  authorizes the call, so nobody can confirm on its behalf.
- **Action descriptor** - an `ActionDescriptor` of escrow contract address,
  invoice key, action kind (`Release` or `Refund`) and amount. The descriptor
  is hashed into a reference with domain `Quittance/ConfirmationAction/v1`, so
  every action keeps its own quorum and a confirmation given for one escrow
  contract does not count for another.
- **Quorum (N)** - the number of distinct observers that must have confirmed
  the action. The comparison is inclusive: exactly `N` confirmations already
  form a quorum.
- **Validity period** - confirmations carry the ledger at which they were given
  and are ignored after a configurable number of ledgers. Observers can revoke
  their own confirmation and removing an observer invalidates that observer's
  outstanding confirmations.

## API

- `initialize(admin, observers, threshold)` configures the quorum exactly once.
  `admin` authorizes the call. `observers` is the observer set (M): it must not
  be empty and must not list the same address twice. `threshold` must be at least
  1 and at most the observer count.
- `add_observer(admin, observer)` / `remove_observer(admin, observer)` change
  the observer set. Lowering the observer count below the threshold is rejected.
  Each change publishes an event and removing an observer invalidates that
  observer's outstanding confirmations.
- `set_threshold(admin, threshold)` changes the stored threshold.
- `set_validity_period(admin, period)` changes the confirmation validity period.
- `propose_admin(admin, pending_admin)` / `accept_admin(new_admin)` perform a
  two-step administrator transfer.
- `confirm(observer, action)` records one observer's confirmation of an action.
- `revoke(observer, action)` revokes the observer's own confirmation.
- `is_confirmed(action) -> bool` returns whether at least the stored threshold
  of distinct observers confirmed the action.
- `confirmation_count(action) -> u32` returns how many distinct observers
  confirmed the action.
- `confirmations_needed(action) -> u32` returns how many confirmations are still
  missing to satisfy the quorum, or `0` once the quorum is reached.
- `has_confirmed(observer, action) -> bool` returns whether a specific observer
  already confirmed the action.
- `action_reference(action) -> BytesN<32>` returns the hashed reference for an
  action.
- `observers()`, `observer_count()`, `is_observer(observer)`, `threshold()`,
  `validity_period()`, `admin()`, `pending_admin()` return configuration.

## Errors

| Error | Meaning |
|-------|---------|
| `AlreadyInitialized` | The quorum was already configured. |
| `NotInitialized` | The quorum was not configured yet. |
| `EmptyObserverSet` | At least one observer is required. |
| `TooManyObservers` | The observer set exceeds `MAX_OBSERVERS` (64). |
| `DuplicateObserver` | The same address was listed twice. |
| `NotObserver` | The caller is not part of the configured observer set. |
| `AlreadyConfirmed` | The observer already confirmed this action. |
| `InvalidThreshold` | The threshold must be at least one. |
| `ThresholdExceedsObservers` | The threshold cannot exceed the observer count. |
| `ObserverNotFound` | The observer to remove is not in the set. |
| `NotConfirmed` | The observer has no active confirmation for this action. |
| `Unauthorized` | The caller is not the administrator. |
| `NoPendingAdmin` | There is no pending administrator transfer. |
| `InvalidValidityPeriod` | The validity period must be positive. |
| `InvalidAmount` | The action amount must be strictly positive. |

## Build and test

```sh
cargo test --manifest-path contracts/confirmation_quorum/Cargo.toml
cargo fmt --manifest-path contracts/confirmation_quorum/Cargo.toml -- --check
cargo clippy --manifest-path contracts/confirmation_quorum/Cargo.toml --all-targets -- -D warnings
```

The crate is independent of the root Cargo workspace and is not connected to
the application or other contracts.

## License

MIT.
