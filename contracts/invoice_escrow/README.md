# invoice_escrow

Soroban contract that holds a token payment for one invoice key until it is
released to the seller, refunded to the payers, or reclaimed after expiry.

## States

```text
Open ──fund (fully)──> Funded ──release──> Released
 │                        │
 ├──cancel──> Cancelled   └──refund──> Refunded
 ├──refund──> Refunded
 └──expired + reclaim──> Open (payer withdraws their contribution)
```

| State | Meaning |
|---|---|
| `Open` | Created and not fully funded. Payer contributions are accepted until expiry. |
| `Funded` | Fully funded. Release is allowed once the hold period ends. |
| `Released` | Full amount transferred to the seller. Final state. |
| `Refunded` | Seller returned funds to contributors. Final state. |
| `Cancelled` | Seller cancelled before any funding. Final state. |

## Public API and authorization

| Function | Authorization | Rules |
|---|---|---|
| `create(seller, invoice_key, token, amount, expires_at, hold_secs)` | Seller | Rejects duplicate keys, `amount <= 0`, `expires_at <= now`, and overflow in `now + hold_secs`. Sets `release_after = now + hold_secs`. Emits `EscrowCreatedEvent`. |
| `create_with_quorum(seller, invoice_key, token, amount, expires_at, hold_secs, quorum)` | Seller | Same as `create`, plus an optional confirmation quorum contract. |
| `fund(payer, invoice_key, amount)` | Payer | Rejects `amount <= 0`, non-`Open` escrows, funding at or after `expires_at`, overfunding, overflow, and a new payer beyond `MAX_CONTRIBUTORS` (32). Partial funding is allowed. Records the payer's contribution. Emits `FundedEvent`. |
| `release(invoice_key)` | Seller | Requires state `Funded`, `now >= release_after`, and quorum confirmation when a quorum is configured. Transfers the full amount to the seller. Emits `ReleasedEvent`. |
| `refund(invoice_key)` | Seller | Allowed in `Open` or `Funded` before release, with funds present. Returns each contribution; up to `MAX_DIRECT_REFUNDS` (20) contributors are paid in the call. Emits `RefundedEvent`. |
| `claim_refund(payer, invoice_key)` | Payer | After a large refund, a contributor beyond the direct batch claims their own contribution. Emits `RefundClaimedEvent`. |
| `reclaim(payer, invoice_key)` | Payer | Allowed only after `expires_at` when the escrow is still `Open` (never fully funded). Returns the payer's contribution. Emits `ReclaimedEvent`. |
| `cancel(invoice_key)` | Seller | Allowed only while state is `Open` and `funded == 0`. Emits `CancelledEvent`. |
| `set_quorum(invoice_key, quorum)` | Seller | Allowed only while `Open` and `funded == 0`. Emits `QuorumUpdatedEvent`. |
| `extend_ttl(invoice_key)` | None | Extends the escrow entry and every contribution entry TTL. |
| `invoice(invoice_key)` | None | Reads the escrow record. |
| `contribution(invoice_key, payer)` | None | Reads one payer's contribution (0 when none). |

State is written before each external token call. A failed or trapped token
transfer reverts the invocation, so no state or event from it persists.

## Storage layout

All state lives in persistent entries keyed by the 32-byte `invoice_key`.

| Key | Value |
|---|---|
| `DataKey::Invoice(invoice_key)` | `EscrowRecord { seller, token, amount, expires_at, release_after, funded, state, quorum, contributors }` |
| `DataKey::Contribution(invoice_key, payer)` | `i128` contribution amount |

Each invoice has its own entry. Writes extend the TTL of the invoice entry and
the changed contribution entry (`TTL_THRESHOLD = 30 * 17_280`,
`TTL_EXTEND_TO = 90 * 17_280` ledgers). `extend_ttl` extends the invoice entry
and all recorded contribution entries.

`contributors` holds at most `MAX_CONTRIBUTORS` (32) distinct payers. `refund`
pays up to `MAX_DIRECT_REFUNDS` (20) contributors immediately to stay within
per-transaction resource limits; any remaining contributions are claimable one
by one with `claim_refund`.

## Events

All events use `#[contractevent]` typed structs. The invoice key is a topic; the
payer is also a topic on funding, reclaim, and refund-claim events.

| Event | Fields |
|---|---|
| `EscrowCreatedEvent` | `invoice_key` (topic), `seller`, `token`, `amount`, `expires_at`, `release_after`, `quorum` |
| `FundedEvent` | `invoice_key` (topic), `payer` (topic), `amount`, `funded` |
| `ReleasedEvent` | `invoice_key` (topic), `seller`, `amount` |
| `RefundedEvent` | `invoice_key` (topic), `seller`, `amount` |
| `RefundClaimedEvent` | `invoice_key` (topic), `payer` (topic), `amount` |
| `ReclaimedEvent` | `invoice_key` (topic), `payer` (topic), `amount` |
| `CancelledEvent` | `invoice_key` (topic), `seller` |
| `QuorumUpdatedEvent` | `invoice_key` (topic), `quorum` |

## Error codes

`EscrowError` reuses the numeric codes and ranges from
`contracts/error_codes` (general `1-99`, invoice `100-199`, payment `200-299`,
amount/scale `400-499`):

| Variant | Code | Shared code / meaning |
|---|---|---|
| `Unauthorized` | 2 | Shared `Unauthorized` |
| `NotFound` | 4 | Shared `NotFound` |
| `AlreadyExists` | 5 | Shared `AlreadyExists` |
| `Expired` | 102 | Shared `InvoiceExpired` |
| `InvalidExpiry` | 104 | Escrow-specific: expiry must be in the future |
| `InvalidState` | 105 | Escrow-specific: wrong state for the action |
| `HoldNotElapsed` | 106 | Escrow-specific: hold period not over |
| `NotExpired` | 107 | Escrow-specific: reclaim before expiry |
| `NothingToReclaim` | 108 | Escrow-specific: no contribution to return |
| `NothingFunded` | 109 | Escrow-specific: refund with no funds |
| `NotContributor` | 110 | Escrow-specific: address did not contribute |
| `TooManyContributors` | 111 | Escrow-specific: `MAX_CONTRIBUTORS` reached |
| `Overfunded` | 200 | Shared payment amount mismatch range |
| `QuorumNotConfirmed` | 205 | Escrow-specific: quorum did not confirm |
| `InvalidAmount` | 400 | Shared `InvalidAmount` |
| `Overflow` | 401 | Shared `AmountOverflow` |

## Confirmation quorum

When `quorum` is set, `release` and `refund` also require the
`confirmation_quorum` contract at that address to report the action as
confirmed. The action descriptor carries this escrow contract's address, the
invoice key, the action kind and the amount, so a confirmation given for one
escrow contract does not count for another. The escrow calls the quorum
contract through its own client interface (`src/quorum.rs`) and does not link
its code.

## Tests

```bash
cd contracts
cargo test -p invoice-escrow
cargo fmt --all -- --check
cargo clippy -p invoice-escrow --all-targets -- -D warnings
```
