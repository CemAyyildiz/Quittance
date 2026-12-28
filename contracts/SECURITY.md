# Contracts security notes

This document covers the authorization, storage lifetime and admin-control
model introduced for issues #1255 and #1256 across the standalone Soroban
crates under `contracts/`. It applies to:

- `receipt_counter_per_seller`
- `settlement_batch_id`
- `memo_commit_reveal`
- `payment_reference_uniqueness`
- `sliding_window_counter`
- `admin_control`
- `seller_kyc_flag`
- `seller_suspension_flag`
- `invoice_status_history`
- `fee_tier_lookup`
- `address_denylist`
- `invoice_total_cap`

## Caller authorization

Soroban authorization is enforced with `Address::require_auth()` on the
address that owns the affected state. Negative tests use explicit
`MockAuth`/`MockAuthInvoke` entries (not `mock_all_auths`) and assert the call
fails without a matching authorization, plus that state is unchanged after
the rejected call.

| Crate | Authorized caller | Entry points |
|---|---|---|
| `receipt_counter_per_seller` | `seller` | `next_receipt_no(seller)` (read-only `last_receipt_no`/`peek_next_receipt_no` require no auth) |
| `settlement_batch_id` | `seller` | `start_batch(seller, invoice_ids, max_size)`; batches are queried by `(seller, batch_id)` |
| `memo_commit_reveal` | stored `committer` | `commit(committer, hash)`, `reveal(memo)` and `cancel(hash)`; `clear_expired(hash)` is permissionless only after `expires_at` |
| `payment_reference_uniqueness` | `claimant` | `claim_reference`, `claim_reference_checked`, `release`; claims are keyed by `(claimant, reference)` |
| `sliding_window_counter` | `owner` | `record`, `prune`, `clear`; counters are keyed by `owner` |
| adopting admin crates | stored admin via `admin_control::require_admin` | privileged writes |

Cross-tenant isolation: seller/claimant/owner addresses are part of every
storage key, so one caller cannot read or mutate another caller's records by
supplying a different id. `settlement_batch_id` includes the seller in the
batch id derivation, so identical invoice key sets owned by two sellers map to
different batches.

## Storage layout and TTL

Persistent entries are used for per-owner data so one account's entries are
not bounded by the contract instance size:

| Crate | Persistent key | Instance key |
|---|---|---|
| `receipt_counter_per_seller` | `DataKey::Counter(seller)` | — |
| `settlement_batch_id` | `DataKey::Batch(seller, batch_id)` | `DataKey::BatchCount` |
| `memo_commit_reveal` | `DataKey::Commitment(hash)` (`{committer, expires_at}`), `DataKey::Expiry(ledger)` | — |
| `payment_reference_uniqueness` | `DataKey::Claim(claimant, reference)` | `DataKey::Count` |
| `sliding_window_counter` | `DataKey::Records(owner)`, bounded to `MAX_RECORDS = 64` with automatic oldest-first pruning | — |
| `admin_control` | — | `prefixed("v1:admin")`, `prefixed("v1:pending_admin")` |

TTL extension goes through `contracts/storage_ttl` (`bump_persistent` /
`bump_instance`) with a production retention of 30 days renew threshold
(`30 * 17_280 = 518_400` ledgers) and 90 days extension
(`90 * 17_280 = 1_555_200` ledgers), matching the other Quittance contracts
(`invoice_escrow`, `confirmation_quorum`, `seller_kyc_flag`,
`invoice_status_history`) and staying inside the network's 6,312,000-ledger
`max_entry_ttl`. The same constants are used on mutations and reads that are
expected to keep records alive. The
`memo_commit_reveal` commitment has a fixed logical expiry of
`COMMITMENT_TTL_LEDGERS = 120_960` ledgers recorded at commit time; an expired
commitment is never accepted by `reveal` (returns `Error::Expired = 2`) and can
only be removed by `clear_expired` after that ledger. TTL extension never
extends the logical expiry.

`sliding_window_counter` accepts at most `MAX_RECORDS = 64` records per owner.
Recording a 65th record prunes the oldest records automatically (including
records exactly on the window boundary) so storage cannot grow without bound.
`prune` and `clear` shrink the same entry and emit actor-scoped events.

## Admin control (`admin_control`)

- Two-step transfer: `propose` (current admin), `accept` (pending admin),
  `cancel_proposal` (current admin), `renounce` (current admin, `confirm =
  true`).
- `propose` rejects the current admin and a new proposal replaces an older one.
- `renounce` permanently clears the admin slot and pending proposal;
  `require_admin` then fails with `AdminError::AdminRenounced = 6` and cannot be
  undone by `init`.
- Every transition publishes an event naming the actor (`actor` topic/data)
  for off-chain auditability.
- Adopting crates removed explicit admin arguments from privileged writes, so
  callers cannot spoof or bypass the stored admin; see
  `contracts/admin_control/README.md` for keys, events and legacy migration
  notes.

## Events

Crates that already published events keep publishing them and include the
acting address where applicable:

- `memo_commit_reveal`: `CommittedEvent`, `RevealedEvent`, `CancelledEvent`,
  `ExpiredClearedEvent` (committer included).
- `payment_reference_uniqueness`: `ReferenceClaimedEvent`,
  `ReferenceReleasedEvent` (claimant included).
- `sliding_window_counter`: `RecordedEvent`, `PrunedEvent`, `ClearedEvent`
  (owner included).
- `receipt_counter_per_seller` and `settlement_batch_id` have no existing
  event convention and therefore add none.

## Error code stability

Existing error discriminants are preserved and new variants are appended:

- `memo_commit_reveal::Error`: `Expired = 2` appended.
- `payment_reference_uniqueness::Error`: `NotClaimed = 2` appended.
- `fee_tier_lookup::TierError`: `AdminRenounced = 5` appended.
- `invoice_status_history::Error`: `AdminRenounced = 3` appended.
- `invoice_total_cap::CapError`: `AdminRenounced = 8` appended.
- `admin_control::AdminError`: dedicated codes 1–6 documented above.

## Migration and deployment notes

- Changing storage keys from instance to persistent entries (or to namespaced
  keys) is a storage migration. Existing deployments need a one-time migration
  of live state before switching to the new code; see each crate's README
  (`Authorization and Storage` / `Admin control and migration`).
- `contracts/storage_ttl` and `contracts/data_key_prefix` are shared helper
  crates; all adopting crates build against one Soroban SDK version (25.x) in
  their lockfiles.
