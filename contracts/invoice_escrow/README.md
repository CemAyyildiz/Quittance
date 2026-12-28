# invoice_escrow

Soroban contract that holds a token payment for one invoice key until it is
released to the seller, refunded to the payers, or reclaimed after expiry. It is
connected to `dispute_flag`: full funding registers the invoice with the
dispute contract, release waits for the dispute window, and a resolver can
settle a disputed invoice with an outcome that this escrow executes.

## Combined state machine

```text
Open ──fund (fully)──> Funded ──release after dispute window──> Released
 │                        │
 ├──cancel──> Cancelled   ├──refund──> Refunded
 ├──refund──> Refunded    ├──dispute resolve──────┐
 └──expired + reclaim──> Open                     ├──ReleaseToSeller──> Released
     (payer withdraws contribution)               ├──RefundToPayers────> Refunded
                                                  └──Split(bps)────────> Released
                          │
                          └──unresolved dispute past MAX_DISPUTE_DURATION
                                 └──reclaim per payer──> Refunded when all reclaimed,
                                                        otherwise Funded with reduced funded
```

```text
                 ┌─────────────────────────────┐
                 │       invoice_escrow        │
                 └─────────────────────────────┘
 seller ──────────create / create_with_quorum / cancel / set_quorum
 seller ──────────release / refund
 payers ──────────fund / reclaim / claim_refund
 dispute contract ─settle_dispute (caller must be the configured dispute address)
 anyone ──────────invoice / contribution / is_contributor / dispute_contract /
                  extend_ttl

                 ┌─────────────────────────────┐
                 │        dispute_flag         │
                 └─────────────────────────────┘
 escrow ──────────register_invoice on full funding
 contributor ─────flag_dispute during the window
 resolver ────────resolve_dispute(ReleaseToSeller | RefundToPayers | Split(bps))
                   └──calls escrow.settle_dispute
```

| State | Meaning |
|---|---|
| `Open` | Created and not fully funded. Payer contributions are accepted until expiry. |
| `Funded` | Fully funded. Registered with the dispute contract. Release is allowed once the hold period ends and the dispute contract reports the invoice finalizable. |
| `Released` | Full amount transferred to the seller, or a `Split`/`ReleaseToSeller` dispute outcome executed. Final state for new deposits; deferred split shares can still be claimed with `claim_refund`. |
| `Refunded` | Funds returned to contributors (seller refund, `RefundToPayers` outcome, or full timeout reclaim). Final state for new deposits; deferred refund shares can still be claimed. |
| `Cancelled` | Seller cancelled before any funding. Final state. |

## Public API and authorization

At deployment, pass `dispute_contract: Address` to the constructor. The escrow
stores that address and uses it for `register_invoice`, `release`, `reclaim`,
and `settle_dispute`. If the configured address is wrong or not a dispute
contract, full funding fails and the entire funding invocation reverts, leaving
no funds in the escrow.

After deploying the escrow, the dispute contract's resolver must call
`set_escrow(<this escrow's id>)` on the dispute contract once. The dispute
contract accepts registrations only from that bound escrow, so full funding
reverts until the binding exists. See `../dispute_flag/README.md` for the
deployment order.

Release is gated by the dispute contract: the seller can release only after
the 7-day dispute window (`DISPUTE_WINDOW_SECS`) that starts at full funding
has closed with no open dispute. An escrow deployed from an earlier version of
this contract has no dispute contract configured and must be redeployed; point
`ESCROW_CONTRACT_ID` and `NEXT_PUBLIC_ESCROW_CONTRACT_ID` at the new instance.

| Function | Authorization | Rules |
|---|---|---|
| `__constructor(dispute_contract)` | Deployer | Stores the dispute contract address and extends instance TTL. |
| `create(seller, invoice_key, token, amount, expires_at, hold_secs)` | Seller | Rejects duplicate keys, `amount <= 0`, `expires_at <= now`, and overflow in `now + hold_secs`. Sets `release_after = now + hold_secs`. Emits `EscrowCreatedEvent`. |
| `create_with_quorum(seller, invoice_key, token, amount, expires_at, hold_secs, quorum)` | Seller | Same as `create`, plus an optional confirmation quorum contract. |
| `fund(payer, invoice_key, amount)` | Payer | Rejects `amount <= 0`, non-`Open` escrows, funding at or after `expires_at`, overfunding, overflow, and a new payer beyond `MAX_CONTRIBUTORS` (32). Partial funding is allowed. When the invoice becomes fully funded, the escrow calls the dispute contract's `register_invoice(escrow, invoice_key, now, DISPUTE_WINDOW_SECS)`; failure reverts the funding. Emits `FundedEvent` (the dispute event is also emitted). |
| `release(invoice_key)` | Seller | Requires state `Funded`, `funded == amount`, `now >= release_after`, quorum confirmation when configured, and dispute `is_finalizable(invoice_key) == true` (window closed and no open dispute). Transfers the full amount to the seller. Emits `ReleasedEvent`. |
| `refund(invoice_key)` | Seller | Allowed in `Open` or `Funded` before release, with funds present. Returns each contribution; up to `MAX_DIRECT_REFUNDS` (20) contributors are paid in the call. Emits `RefundedEvent`. |
| `settle_dispute(invoice_key, outcome)` | Configured dispute contract only | Requires a `Funded` escrow with `funded == amount`. Executes `ReleaseToSeller`, `RefundToPayers`, or `Split(bps)`. Emits the matching `ReleasedEvent` or `RefundedEvent` plus `DisputeSettledEvent`. |
| `claim_refund(payer, invoice_key)` | Payer | After a large refund, or after a split left part of the payer share claimable (`Released` with the claimable flag), a contributor claims their own contribution. Emits `RefundClaimedEvent`. |
| `reclaim(payer, invoice_key)` | Payer | In `Open`, allowed only after `expires_at` and only when not fully funded. In `Funded`, allowed only once the dispute contract reports `is_dispute_timed_out(invoice_key) == true` (dispute unresolved past `MAX_DISPUTE_DURATION`). Returns the payer's contribution. Emits `ReclaimedEvent`. |
| `cancel(invoice_key)` | Seller | Allowed only while state is `Open` and `funded == 0`. Emits `CancelledEvent`. |
| `set_quorum(invoice_key, quorum)` | Seller | Allowed only while `Open` and `funded == 0`. Emits `QuorumUpdatedEvent`. |
| `extend_ttl(invoice_key)` | None | Extends the escrow entry and every contribution entry TTL. |
| `invoice(invoice_key)` | None | Reads the escrow record. |
| `contribution(invoice_key, payer)` | None | Reads one payer's contribution (0 when none). Used by the dispute contract's cross-contract contributor check. |
| `is_contributor(invoice_key, payer)` | None | Returns whether the payer currently has a positive contribution. |
| `dispute_contract()` | None | Returns the configured dispute contract address. |

`DISPUTE_WINDOW_SECS` is 7 days (`604_800` seconds). The window is inclusive
for flagging and release is allowed only after it closes with no unresolved
dispute. `MAX_DISPUTE_DURATION` is also 7 days; an unresolved dispute past that
duration lets payers reclaim so funds cannot be locked permanently.

State is written before each external token call. A failed or trapped token
transfer reverts the invocation, so no state or event from it persists.

### Split outcome rounding

`Split(bps)` gives the seller `floor(amount * bps / 10_000)` and the remaining
`payer_pool` to contributors. Each contributor gets
`floor(payer_pool * contribution / total)`; any rounding dust goes to the **last
contributor** in the escrow's contributor list. Example: amount `100`, two equal
contributors, `Split(3_333)` → seller `33`, first payer `33`, last payer `34`.
`bps` must be in `0..=10_000`, otherwise `InvalidOutcome`.

## Storage layout

All escrow state lives in persistent entries keyed by the 32-byte `invoice_key`.

| Key | Value |
|---|---|
| `DataKey::Invoice(invoice_key)` | `EscrowRecord { seller, token, amount, expires_at, release_after, funded, state, quorum, contributors }` |
| `DataKey::Contribution(invoice_key, payer)` | `i128` contribution amount (during a split's claimable phase, the remaining share) |
| `DataKey::Claimable(invoice_key)` | Boolean flag enabling `claim_refund` while state is `Released` after a split |
| `DataKey::DisputeContract` | Configured dispute contract `Address` (instance storage) |

Each invoice has its own entry. Writes extend the TTL of the invoice entry and
the changed contribution entry (`TTL_THRESHOLD = 30 * 17_280`,
`TTL_EXTEND_TO = 90 * 17_280` ledgers). `extend_ttl` extends the invoice entry
and all recorded contribution entries.

`contributors` holds at most `MAX_CONTRIBUTORS` (32) distinct payers. `refund`
and `RefundToPayers` pay up to `MAX_DIRECT_REFUNDS` (20) contributors immediately
to stay within per-transaction resource limits; any remaining contributions are
claimable one by one with `claim_refund`. A `Split` uses the same direct batch
limit, marks the escrow claimable if any payer share is deferred, and stores each
deferred share in that payer's contribution entry.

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
| `DisputeSettledEvent` | `invoice_key` (topic), `outcome`, `seller_amount`, `payer_amount` |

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
| `DisputeNotFinalizable` | 112 | Escrow-specific: dispute window still open or dispute unresolved |
| `DisputeNotConfigured` | 113 | Escrow-specific: no dispute contract configured |
| `InvalidOutcome` | 114 | Escrow-specific: split bps out of range |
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

`tests/dispute_window.rs` registers the escrow, dispute contract, and a test SAC
token together and covers: full-funding registration, release blocked by the
open window and by an open dispute, all three outcomes including the one-stroop
split remainder, timeout reclaim, unauthorized `settle_dispute`, invalid split
bps, wrong dispute contract address, and resolver rotation.

```bash
cd contracts/invoice_escrow
cargo test
cargo fmt -- --check
cargo clippy -- -D warnings
```

From the workspace root:

```bash
cd contracts
cargo test -p invoice-escrow
cargo fmt --all -- --check
cargo clippy -p invoice-escrow --all-targets -- -D warnings
```
