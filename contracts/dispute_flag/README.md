# dispute_flag

Soroban contract that tracks the dispute window for escrow-backed invoices and
lets an authorized resolver settle a disputed invoice with an outcome that the
escrow executes.

`invoice_escrow` holds the funds. When an invoice becomes fully funded, the
escrow registers it with this contract through a cross-contract call authorised
by the escrow's own address. `release` in the escrow asks `is_finalizable`
before paying the seller. A contributor can flag the invoice during the window,
which blocks release until the resolver settles it. If a dispute is left
unresolved past its maximum duration, payers can reclaim from the escrow.

Off-chain evidence storage, multiple resolvers, and juries are out of scope.

## Combined state machine

```text
                 escrow Open
                     │ full fund (cross-contract register_invoice)
                     ▼
        escrow Funded + dispute window open
          │                         │
          │ release after window    │ contributor flag_dispute
          │ (is_finalizable=true)  ▼
          │                   Dispute open (resolved=false)
          │                         │
          │                         ├── resolver resolve_dispute(outcome)
          │                         │      └─► escrow.settle_dispute
          │                         │            ├── ReleaseToSeller ─► Released
          │                         │            ├── RefundToPayers ──► Refunded
          │                         │            └── Split(bps) ──────► Released
          │                         │
          │                         └── unresolved past MAX_DISPUTE_DURATION
          │                                └─► payers reclaim from escrow
          ▼
       Released

Dispute window is inclusive: a flag at paid_at + window_secs is valid; release
is blocked until now > paid_at + window_secs with no unresolved dispute.
```

Who may call what:

```text
                    ┌──────────────────────────────┐
                    │        dispute_flag          │
                    └──────────────────────────────┘
 escrow contract ──register_invoice──► registers a fully funded invoice
 contributor ──────flag_dispute──────► opens a dispute (requires positive
                                       contribution in the escrow; 32-byte
                                       evidence hash)
 current resolver ─resolve_dispute────► chooses outcome; calls escrow
                                       settle_dispute and marks resolved
 current resolver ─propose_resolver──► names next resolver (two-step)
 proposed resolver ─accept_resolver──► becomes the current resolver
 anyone ───────────read calls────────► record, payment, outcome, resolver,
                                       pending_resolver, is_finalizable,
                                       is_dispute_timed_out, deadline, timeout
 anyone ───────────extend_ttl────────► refreshes the stored record TTL

                    ┌──────────────────────────────┐
                    │        invoice_escrow        │
                    └──────────────────────────────┘
 seller ────────────create / create_with_quorum / cancel / set_quorum
 payers ────────────fund / reclaim / claim_refund
 seller ────────────release (only when dispute is_finalizable) / refund
 dispute contract ──settle_dispute (only when caller is configured dispute
                    contract; executes ReleaseToSeller / RefundToPayers / Split)
```

## What it does

At deployment, pass the initial `resolver: Address` to the constructor. The
resolver then binds the one escrow contract with `set_escrow(escrow)`. The
binding is written once and cannot be changed; `register_invoice` rejects any
other address (`UnknownEscrow`), so a third party cannot register an invoice
key before the escrow does. Until an escrow is bound, registration fails with
`EscrowNotConfigured`.

Deployment order:

1. Deploy `dispute_flag` with `--resolver <address>`.
2. Deploy `invoice_escrow` with `--dispute_contract <dispute_flag id>`.
3. As the resolver, call `set_escrow --escrow <invoice_escrow id>` on
   `dispute_flag`. Full funding reverts until this step is done.

The escrow contract calls `register_invoice(escrow, invoice_key, paid_at,
window_secs)` after full funding; the escrow's own address must authorize the
call. This replaces the old manual `record_payment` flow.

Any current contributor recorded by the escrow can call `flag_dispute` with a
32-byte evidence hash. `flag_dispute` verifies the caller's contribution by a
cross-contract `contribution` read of the escrow, so an address that never
contributed or whose contribution was reclaimed gets `NotContributor`.

The resolver settles a flagged dispute with one of three `DisputeOutcome`
values:

| Outcome | Escrow effect |
|---|---|
| `ReleaseToSeller` | Pays the full amount to the seller; escrow state becomes `Released`. |
| `RefundToPayers` | Refunds each contribution to its payer; escrow state becomes `Refunded`. |
| `Split(bps)` | Pays the seller `floor(amount * bps / 10_000)` and the rest to payers; escrow state becomes `Released`. |

### Split remainder rule

`Split(bps)` uses integer arithmetic only:

1. `seller_amount = floor(amount * bps / 10_000)`.
2. `payer_pool = amount - seller_amount`.
3. Each contributor gets `floor(payer_pool * contribution / total)`.
4. Any rounding dust is added to the **last contributor** in the escrow's
   contributor list.

The rule is tested with a one-stroop remainder: an amount of `100` split at
`3_333` bps between two equal contributors gives the seller `33`, the first
payer `33`, and the last payer `34` (`33 + 34 = 67` is the payer pool).

### Dispute timeout

`MAX_DISPUTE_DURATION` caps how long an unresolved dispute can block funds. Once
`now > flagged_at + MAX_DISPUTE_DURATION`, `is_dispute_timed_out` returns true
and the escrow allows payers to `reclaim` their contributions. A resolved
dispute never reports timed out.

### Resolver rotation

Resolver transfer is two-step to prevent handing the role to a wrong address:

1. The current resolver calls `propose_resolver(new_resolver)`.
2. Only `new_resolver` can call `accept_resolver(new_resolver)` to become the
   current resolver. The pending entry is cleared.
3. Calling accept with no proposal returns `NoPendingResolver`; calling with a
   different address returns `ResolverMismatch`.

### TTL and events

Every write (`register_invoice`, `flag_dispute`, `resolve_dispute`) extends the
persistent record TTL (`TTL_THRESHOLD = 30 * 17_280`,
`TTL_EXTEND_TO = 90 * 17_280` ledgers) and the instance storage TTL. Reads do
not write unless they refresh an existing record. Resolver updates extend the
instance TTL. The contract publishes typed events for registration, flag,
resolution, resolver proposal, and resolver acceptance.

## Public API

```rust
__constructor(env: Env, resolver: Address)

resolver(env: Env) -> Address
pending_resolver(env: Env) -> Option<Address>
propose_resolver(env: Env, new_resolver: Address) -> Result<(), Error>
accept_resolver(env: Env, new_resolver: Address) -> Result<(), Error>

escrow(env: Env) -> Option<Address>
set_escrow(env: Env, escrow: Address) -> Result<(), Error>

register_invoice(env: Env, escrow: Address, invoice_key: BytesN<32>, paid_at: u64, window_secs: u64) -> Result<(), Error>
flag_dispute(env: Env, invoice_key: BytesN<32>, payer: Address, evidence_hash: BytesN<32>) -> Result<bool, Error>
resolve_dispute(env: Env, invoice_key: BytesN<32>, outcome: DisputeOutcome) -> Result<bool, Error>

is_finalizable(env: Env, invoice_key: BytesN<32>) -> bool
is_dispute_timed_out(env: Env, invoice_key: BytesN<32>) -> bool
dispute_deadline(env: Env, invoice_key: BytesN<32>) -> Option<u64>
dispute_timeout(env: Env, invoice_key: BytesN<32>) -> Option<u64>
record(env: Env, invoice_key: BytesN<32>) -> Option<DisputeRecord>
payment(env: Env, invoice_key: BytesN<32>) -> Option<DisputeRecord>
outcome(env: Env, invoice_key: BytesN<32>) -> Option<DisputeOutcome>
extend_ttl(env: Env, invoice_key: BytesN<32>) -> Result<(), Error>
```

Constants: `DISPUTE_WINDOW_SECS = 604_800` (7 days),
`MAX_DISPUTE_DURATION = 604_800` (7 days), `BPS_DENOMINATOR = 10_000`.

The contract reads `env.ledger().timestamp()`; callers cannot supply `now`.
The dispute deadline is **inclusive**: a flag at
`paid_at + window_secs` is allowed, and one second later returns
`WindowClosed`. `is_finalizable` is false for unknown invoices, an unclosed
window, or an open dispute; it is true after the window closes with no dispute,
or once the resolver has resolved the dispute. An unknown or archived record is
never finalizable.

`register_invoice` rejects a future `paid_at` (`FuturePayment`), zero or
overflowing `window_secs` (`InvalidWindow`), and duplicate registration
(`AlreadyRecorded`). `flag_dispute` rejects after resolution
(`AlreadyResolved`), a second flag (`AlreadyDisputed`), a closed window
(`WindowClosed`), and a non-contributor (`NotContributor`). `resolve_dispute`
requires a flagged, unresolved dispute and validates `Split(bps)` against the
fee-bps-clamp range `0..=10_000` (`InvalidOutcome` otherwise). Successful flag
and resolution calls return `true`. Once resolved, the invoice cannot be flagged
again.

## Storage layout

| Key | Value |
|---|---|
| `DataKey::Resolver` | current resolver `Address` (instance storage) |
| `DataKey::PendingResolver` | proposed resolver `Address`, when present (instance storage) |
| `DataKey::PaymentV2(invoice_key)` | `DisputeRecord { escrow, paid_at, window_secs, disputed, flagged_at, resolved, evidence_hash, outcome }` |
| `DataKey::Payment(Symbol)` | legacy v1 key, retained only to avoid collisions |

The invoice key is derived from the domain, network id, and invoice id as
documented in `contracts/invoice_key`.

## Events

All events use `#[contractevent]` typed structs.

| Event | Fields |
|---|---|
| `InvoiceRegisteredEvent` | `invoice_key` (topic), `escrow`, `paid_at`, `window_secs` |
| `DisputeFlaggedEvent` | `invoice_key` (topic), `payer` (topic), `evidence_hash`, `flagged_at` |
| `DisputeResolvedEvent` | `invoice_key` (topic), `resolver` (topic), `outcome` |
| `ResolverProposedEvent` | `current_resolver`, `pending_resolver` |
| `ResolverUpdatedEvent` | `old_resolver` (topic), `new_resolver` (topic) |
| `EscrowBoundEvent` | `escrow` |

## Error codes

| Variant | Code | Meaning |
|---|---|---|
| `AlreadyRecorded` | 1 | Invoice is already registered |
| `PaymentNotFound` | 2 | No dispute record for the invoice key |
| `WrongPayer` | 3 | Legacy code; retained for compatibility |
| `FuturePayment` | 4 | `paid_at` is after the current ledger timestamp |
| `InvalidWindow` | 5 | `window_secs` is zero or overflows |
| `WindowClosed` | 6 | Flag attempted after the inclusive deadline |
| `AlreadyDisputed` | 7 | A dispute is already open |
| `NotDisputed` | 8 | Resolve attempted before any flag |
| `AlreadyResolved` | 9 | Dispute is already resolved |
| `InvalidOutcome` | 10 | `Split(bps)` outside `0..=10_000` |
| `NoPendingResolver` | 11 | Accept attempted with no proposal |
| `NotContributor` | 12 | Address does not currently have a positive contribution in the escrow |
| `ResolverMismatch` | 13 | Accept caller does not match the pending resolver |
| `EscrowAlreadySet` | 14 | An escrow contract is already bound; the binding cannot change |
| `EscrowNotConfigured` | 15 | No escrow contract has been bound yet |
| `UnknownEscrow` | 16 | Registration attempted by an address other than the bound escrow |

## Edge cases

- **Flag in the last second**: the window is inclusive; a flag in the same
  ledger second where the window closes succeeds, and a flag one second later
  returns `WindowClosed`.
- **Wrong dispute address at escrow deployment**: the escrow's full-funding
  `register_invoice` cross-call fails, so the whole funding invocation reverts;
  no funds are kept and the invoice stays `Open`.
- **Contributor reclaimed before flagging**: the cross-contract contribution
  read returns 0, so `flag_dispute` returns `NotContributor`.
- **Reclaimed contribution after timeout**: once a dispute times out, payers can
  reclaim from the escrow; the dispute itself is still recorded as disputed if
  the resolver never settles it.
- **Split rounding dust**: goes to the last contributor in the escrow's list;
  the tested one-stroop example is documented above.
- **Unresolved dispute past maximum duration**: `is_dispute_timed_out` becomes
  true and escrow `reclaim` is allowed, so funds cannot be locked forever.

## Build and test

From the repository root:

```bash
cd contracts/dispute_flag
cargo test
cargo fmt -- --check
cargo clippy -- -D warnings
cargo build --target wasm32v1-none --release
```

The final command requires the `wasm32v1-none` target installed by the shared
`contracts/rust-toolchain.toml`. This crate is a member of the workspace.
