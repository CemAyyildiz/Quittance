# Recurring Invoice Contract

A Soroban contract that stores recurring subscriptions and pulls one scheduled
payment per `charge` call within a payer's token allowance.

## Flow

1. `propose(seller, payer, token, amount, interval_secs, first_due, max_charges, catch_up_limit)`
   creates a pending subscription. Requires seller authorization. `first_due`
   must not be in the past.
2. The payer grants the contract a token allowance of at least `amount`.
3. `accept(payer, id)` verifies the allowance and activates the subscription.
4. `charge(id)` can be called by anyone. It uses `recurring_schedule::next_due`
   to find whether a period is due, pulls exactly one period with
   `transfer_from`, and increments `charges_made`. A period can never be
   charged twice and charges never exceed `max_charges`. Only the latest
   `catch_up_limit` due periods can be collected; older missed periods are
   skipped for good, so a long outage never pulls more than `catch_up_limit`
   periods.
5. `cancel(caller, id)` stops future charges. Available to the payer and the
   seller.

If the token pull fails (low balance or expired allowance), state is unchanged,
a `charge_failed` event is published, and `charge` returns `false` without
trapping. Events are published for `propose`, `accept`, `charge`,
`charge_failed`, and `cancel`. Subscriptions live in persistent storage with
a TTL of about 90 days that is extended on every read and write; anyone can
call `extend_ttl(id)` to keep an idle subscription alive.

The `charge` event value is `(period, amount, charges_made, seller, payer,
token)`. `charge_failed` carries `(period, charges_made, reason)` where the
reason is the `AllowanceTooLow`, `InsufficientBalance` or `TransferFailed`
error code.

The allowance is per payer and token, not per subscription: one allowance to
this contract is shared by every subscription the payer accepted for that
token. Keep the allowance at the total the payer is willing to be charged.

## Backend indexing

`backend/src/services/recurring-indexing.service.ts` reads `charge` events
through `SorobanRpcClient` (`getEvents`), creates one paid invoice per charge
with a deterministic id (`recurring-<sub>-<period>`), links it to the
subscription, and stores the transaction hash as proof. Indexing is idempotent
by invoice id and transaction hash. `POST /api/recurring/sync` is an operator
route: it requires `Authorization: Bearer $RECURRING_SYNC_TOKEN`, reads only
events emitted by `RECURRING_CONTRACT_ID`, and takes `startLedger` and an
optional `limit` (1-200).

`GET /api/recurring/subscriptions` (with the seller session) lists subscriptions and
their charge history for a seller. The frontend page at `/recurring` renders it.

## Tests

```bash
cd contracts
cargo test -p recurring-invoice
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
```
