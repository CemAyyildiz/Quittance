# Recurring Invoice Contract

A Soroban contract that stores recurring subscriptions and pulls one scheduled
payment per `charge` call within a payer's token allowance.

## Flow

1. `propose(seller, payer, token, amount, interval_secs, first_due, max_charges, catch_up_limit)`
   creates a pending subscription. Requires seller authorization.
2. The payer grants the contract a token allowance of at least `amount`.
3. `accept(payer, id)` verifies the allowance and activates the subscription.
4. `charge(id)` can be called by anyone. It uses `recurring_schedule::next_due`
   to find whether a period is due, pulls exactly one period with
   `transfer_from`, and increments `charges_made`. A period can never be
   charged twice and charges never exceed `max_charges`.
5. `cancel(caller, id)` stops future charges. Available to the payer and the
   seller.

If the token pull fails (low balance or expired allowance), state is unchanged,
a `charge_failed` event is published, and `charge` returns `false` without
trapping. Events are published for `propose`, `accept`, `charge`,
`charge_failed`, and `cancel`. Subscriptions live in persistent storage with
TTL extension on every read/write path that mutates them.

## Backend indexing

`backend/src/services/recurring-indexing.service.ts` reads `charge` events
through `SorobanRpcClient` (`getEvents`), creates one paid invoice per charge
with a deterministic id (`recurring-<sub>-<period>`), links it to the
subscription, and stores the transaction hash as proof. Indexing is idempotent
by invoice id and transaction hash.

`GET /api/recurring/subscriptions?sellerPublicKey=<key>` lists subscriptions and
their charge history for a seller. The frontend page at `/recurring` renders it.

## Tests

```bash
cd contracts/recurring_invoice
cargo test
cargo fmt -- --check
cargo clippy --all-targets -- -D warnings
```
