# `quittance-invoice-escrow`

Soroban smart contract that holds token payments until release or refund
under stated rules.

The `invoice_escrow` crate provides an on-chain escrow that takes custody
of the payer's tokens and releases them under stated rules (after hold
period, full funding, or upon expiry). This gives the helper crates
something to guard and enables trustless payment lifecycle management.

## Why

Quittance invoices currently rely on the seller's goodwill for refunds:
payment is a plain transfer, and a refund depends entirely on the seller's
willingness to return funds. An escrow contract that takes custody of the
payer's tokens and releases them under stated rules is the missing piece
that would give the helper crates something to guard.

This crate provides:

- **Custody**: Payer tokens are held by the contract, not the seller.
- **Release rules**: Funds release after hold period + full funding.
- **Refund rules**: Seller can refund contributors at any time before release.
- **Reclaim rules**: Payer can withdraw contribution if invoice expired
  without full funding.
- **Cancellation**: Seller can cancel while nothing is funded.

## Public API

| Function | Returns | Purpose |
|---|---|---|
| `__constructor()` | — | (No-op; state is per-invoice, not global.) |
| `create(seller, invoice_key, token, amount, expires_at, hold_secs)` | `Result<(), ErrorCode>` | Create a new escrow invoice. Requires seller auth. Rejects duplicates, non-positive amounts, and past expiries. Emits `Event::InvoiceCreated`. |
| `fund(payer, invoice_key, amount)` | `Result<bool, ErrorCode>` | Contribute funds to an invoice. Requires payer auth. Supports partial funding up to the total. Records each payer's contribution. Emits `Event::Funded`. Returns `true` if now fully funded. |
| `release(invoice_key)` | `Result<(), ErrorCode>` | Release the full amount to the seller. Only callable after the hold period has elapsed (current block >= hold_after) and the invoice is fully funded. Emits `Event::Released`. |
| `refund(invoice_key)` | `Result<(), ErrorCode>` | Refund all funds to the seller at any time before release. Emits `Event::Refunded`. |
| `reclaim(payer, invoice_key)` | `Result<(), ErrorCode>` | Let a payer withdraw their contribution if the invoice expired without being fully funded. Only callable after expiry. Emits `Event::Reclaimed`. |
| `cancel(invoice_key)` | `Result<(), ErrorCode>` | Cancel an invoice. Seller-only. Allowed only while nothing is funded. Emits `Event::Cancelled`. |

## States

Invoices transition through the following state machine:

| State | Description |
|---|---|
| `Open` | Invoice created, awaiting funding. |
| `Funded` | Fully funded, holding period elapsed, ready for release. |
| `Released` | Funds released to seller. |
| `Refunded` | Funds refunded (to seller, who then distributes, or proportionally). |
| `Cancelled` | Invoice cancelled, no funds were contributed. |

Transitions: `Open` → `Funded` → `Released`; `Open` → `Refunded`; `Open` → `Cancelled`; any state → `Refunded`; `Funded` → `Refunded`; `Funded` → `Cancelled` (if unfunded); expired `Open`/`Funded` → `Refunded` via `reclaim`.

## Authorization

| Function | Requires |
|---|---|
| `create` | Seller's authorization |
| `fund` | Payer's authorization |
| `release` | Seller's authorization |
| `refund` | Seller's authorization |
| `reclaim` | Payer's authorization |
| `cancel` | Seller's authorization, only when `funded == 0` |

## Storage Layout

Per-invoice persistent entry (key derived from `invoice_key`):

| Field | Type | Description |
|---|---|---|
| `seller` | `Address` | Invoice seller |
| `token` | `Address` | Token contract address (XLM or credit asset) |
| `amount` | `i128` | Total required amount (stroops / base units) |
| `funded` | `i128` | Amount currently funded |
| `expiry` | `u64` | Ledger timestamp when invoice expires |
| `hold_after` | `u64` | Ledger timestamp after which release is allowed |
| `state` | `State` | Current state (Open, Funded, Released, Refunded, Cancelled) |
| `funders` | `Vec<(Address, i128)>` | Vector of (payer, contributed_amount) pairs |

TTL: Every write extends the entry's TTL via `extend_invoice_ttl`, preventing
premature expiry. The default threshold is 100 ledgers; extension append is
120 ledgers (~10 minutes on Testnet/Futurenet).

## Events

| Event | Parameters |
|---|---|
| `InvoiceCreated` | `invoice_key`, `seller`, `token`, `amount`, `expires_at`, `hold_secs` |
| `Funded` | `invoice_key`, `payer`, `amount` |
| `Released` | `invoice_key`, `seller`, `amount` |
| `Refunded` | `invoice_key`, `seller`, `amount` |
| `Cancelled` | `invoice_key`, `seller`, `amount` |
| `Reclaimed` | `invoice_key`, `payer`, `amount` |

All arithmetic is checked; state is updated before external token calls. The
contract does not directly transfer tokens — it records contributions and
relies on the surrounding architecture or a separate token transfer step
to move assets. The contract emits events that off-chain indexers or
downstream contracts can subscribe to.

## Error Codes

Uses shared `quittance-error-codes` convention (range 100-199 for invoices):

| Code | Meaning |
|---|---|
| `InternalError = 1` | Unexpected internal error |
| `Unauthorized = 2` | Caller lacks permission |
| `InvalidArgument = 3` | Invalid function argument |
| `NotFound = 4` | Invoice not found |
| `AlreadyExists = 5` | Invoice key already exists |
| `InvoiceExpired = 102` | Invoice expiry has passed |
| `PaidExceedsTotal = 200` | Payment exceeds invoice total |
| `InvoiceNotReady = 300` | Hold period has not elapsed |
| `InvoiceNotExpired = 301` | Invoice has not yet expired |

## Notes

- The contract does not implement direct token transfers — it records
  contributions and relies on the surrounding architecture or a separate
  token transfer step to move assets. Off-chain workers or downstream
  contracts can listen to emitted events to drive token movements.
- Partial funding is supported: the contract tracks each contributor's
  amount and the total funded, and release requires full funding.
- The `reclaim` function allows a payer to withdraw their contribution
  only after the invoice expiry if the invoice was not fully funded.
- The `cancel` function is allowed only while `funded == 0`.
- Events are defined in the `events` module and emitted on each state
  change. In a full Soroban deployment, use `env.events().publish()` instead
  of the shamlet placeholder.
- See `contracts/error_codes/src/lib.rs` for the full shared error-code
  convention.
- See `contracts/storage_ttl/src/lib.rs` for TTL management patterns.