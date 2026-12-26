# quittance-storage-ttl

Soroban helper crate wrapping `extend_ttl`-style bumps for instance,
persistent, and temporary data keys.

## Overview

Soroban ledger entries have a finite TTL (time-to-live). Once the TTL
expires, the entry is archived and inaccessible until restored. This
crate provides thin wrappers around the SDK `extend_ttl` methods so
that every Quittance contract uses the same bump logic with consistent
threshold and ledger-count defaults.

## Usage

```rust
use soroban_sdk::{Env, Symbol};
use quittance_storage_ttl;

let env: Env = /* … */;
let key = Symbol::new(&env, "invoice_data");

// Bump a single persistent key with custom threshold/extension values
quittance_storage_ttl::bump_persistent(&env, &key, 100, 500);

// Bump the entire instance storage
quittance_storage_ttl::bump_instance(&env, 100, 500);

// Bump a temporary key
quittance_storage_ttl::bump_temporary(&env, &key, 100, 500);

// Or use the production defaults: 30-day threshold, 90-day extension
quittance_storage_ttl::bump_persistent_default(&env, &key);
```

## API

| Function | Storage type | Parameters |
|---|---|---|
| `bump_instance` | Instance | `env, threshold, ledgers_to_add` |
| `bump_persistent` | Persistent | `env, key, threshold, ledgers_to_add` |
| `bump_temporary` | Temporary | `env, key, threshold, ledgers_to_add` |

- **threshold**: minimum ledgers remaining before triggering extension.
- **ledgers_to_add**: number of additional ledgers to append to the
  current TTL.

`DEFAULT_THRESHOLD = 30 * 17_280 = 518_400` ledgers (30 days) and
`DEFAULT_LEDGERS = 90 * 17_280 = 1_555_200` ledgers (90 days) at the network's
5-second ledger close time. This matches the other Quittance contracts and
stays below the network's 6,312,000-ledger `max_entry_ttl`. Callers with
shorter-lived data (for example temporary keys) can pass explicit smaller
values to the `bump_*` functions.

## Test

```sh
cargo test -p quittance-storage-ttl
```

The tests cover the default threshold/ledger constants, compile-time wiring of the default and generic bump helpers, and the TTL extension boundary at `valid_until` (inclusive threshold, with `ledgers_to_add` exceeding the threshold).

## License

MIT
