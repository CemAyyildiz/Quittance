# Verification rules

Quittance verifies on-chain Stellar payments by checking that the received transaction matches the invoice expectations. Verification queries the Stellar network via [Horizon](https://developers.stellar.org/docs/data/horizon) — no external oracle or third-party API is required.

## How verification works

When a payer submits a Stellar payment, the payer can trigger verification by providing the transaction hash. The backend fetches the transaction and its operations from Horizon, then checks the following fields against the invoice record.

## Verified fields

### Memo

The transaction **memo** must exactly match the invoice memo. The memo is how Quittance links an on-chain payment to a specific invoice. Verification compares the `memo` field on the Horizon transaction resource (`/transactions/{hash}`) against the stored invoice memo. Type and value must both match.

### Amount

The payment operation **amount** must match the invoice amount (within the asset's precision). The amount is read from the payment operation in the transaction's operations endpoint (`/transactions/{hash}/operations`). Both values are compared after normalising to 7 decimal places to avoid floating-point mismatches.

### Destination

The payment operation **to** field must match the invoice creator's Stellar public key. This ensures the payment was received by the correct account and not an unintended destination. The destination is read from the payment operation's `to` field via Horizon.

> **Note on current implementation:** The MVP backend (`server-mvp.ts`) actively verifies the `to` field matches the invoice's `sellerPublicKey`. However, the full-server implementation (`invoice.controller.ts`) currently omits this destination check.

### Asset

A Stellar asset is identified by the pair **(code, issuer)**, never by the code alone. Anyone can issue a token whose `asset_code` is `USDC`, so comparing codes alone would let a worthless look-alike settle a real USDC invoice. See [`ASSETS.md`](./ASSETS.md).

Verification applies these rules, in order:

1. **Native invoices.** An `XLM` invoice is settled only by a payment Horizon reports as `asset_type: "native"`. A *credit* asset whose code happens to be `XLM` does not settle it.
2. **Code.** `paymentOp.asset_code` must equal `invoice.assetCode`.
3. **Issuer.** For a credit asset, `paymentOp.asset_issuer` must equal `invoice.assetIssuer`.

Rule 3 **fails closed**: an invoice that records no `assetIssuer` for a credit asset cannot be settled at all, rather than being settleable by any token sharing its code. An asset nobody pinned is not an asset anyone agreed to accept. Issuers are compared after trimming surrounding whitespace; an empty issuer counts as none.

The rules live in `paymentAssetMatchesInvoice` (`backend/src/utils/verify-invoice-payment.ts`) and are used by both the pure matcher and the MVP verify handler, so the two cannot drift apart.

> **Note on current implementation:** these checks are enforced on the MVP path (`server-mvp.ts`). The full-server controller implementation does not yet apply them.

## Verification flow

1. Payer submits a Stellar transaction and provides the transaction hash.
2. Backend fetches the transaction from Horizon (`/transactions/{hash}`) and its operations (`/transactions/{hash}/operations`).
3. The payment operation is extracted from the operations list.
4. Each field (memo, amount, destination, asset) is compared against the invoice.
5. If all fields match, the invoice is marked as paid and a proof record is generated.
6. If any field does not match, verification fails and an error is returned.

## Invoice expiry

Every invoice carries an `expiresAt`. On the MVP path (`server-mvp.ts`) expiry is enforced in two places:

- **A periodic sweep.** `markExpiredInvoices()` runs every 60 seconds — the same cadence the Postgres path uses in `payment-monitor.service.ts` — transitioning past-due `PENDING` invoices to `EXPIRED`. Reads (`GET /api/invoices/:id`, the list, and stats) sweep as well, so a lookup made a second after expiry cannot report a stale `PENDING` while waiting for the next tick.
- **A settlement guard.** `POST /api/invoices/:id/verify` decides expiry *before* contacting Horizon: a stale invoice is not settleable whatever the chain says, so there is no reason to spend the round trip.

An invoice is expired once `expiresAt` is strictly in the past, matching the storage sweep; an invoice verified at exactly `expiresAt` is still settleable. A past-due invoice returns `INVOICE_EXPIRED` whether or not the sweep has reached it yet, so the answer does not depend on sweep timing.

An `expiresAt` value that cannot be parsed is not treated as expired.

## Refunds

Refunds are separate Stellar payments from the seller to the payer. Each refund uses a text memo `QRF-` followed by the first 24 lowercase hexadecimal characters of `SHA-256(invoiceId)`; this deterministic 28-byte reference cannot be mistaken for the invoice's payment memo. The seller selects the original payment, and each refund is capped at that payment's unrefunded amount. Verified refunds are stored individually; the invoice is `PARTIALLY_REFUNDED` until the refunded total equals the invoice amount, then `REFUNDED`.

The backend accepts a successful transaction with exactly one payment or claimable-balance operation, the expected text memo and reference, the seller as source, the selected payer as destination/sole unconditional claimant, the invoice's exact asset, a positive amount within the remaining refundable balance, and a ledger sequence. A claimable-balance refund lets a payer receive funds later even when their account is currently unfunded. Recording is idempotent by refund transaction hash and the per-payment cap is enforced atomically in memory and Postgres.

## Claimable balances

When a seller cannot receive the invoice asset directly, the payer may fund one `create_claimable_balance` operation instead. The transaction must have the invoice's text memo, exact asset, full remaining invoice amount, a valid invoice-bounded time limit and a ledger sequence. It must create exactly two claimants: the seller's base account with an unconditional predicate, and the payer with `not(before_absolute_time(invoice.expiresAt + 30 days))`. Any additional claimant or an unconditional payer reclaim predicate is rejected. A verified balance moves the invoice to `CLAIMABLE` and records its balance ID.

The seller claims through `claim_claimable_balance`, optionally preceded by the seller's exact asset trustline operation. The seller's successful claim moves the invoice to `PAID`, recording both funding and claim transaction hashes. A successful claim by the payer is accepted only at or after the recorded reclaim time and moves the invoice to `EXPIRED`; the status history notes the reclaim. `CLAIMABLE` invoices do not expose a paid proof.

## Fee sponsorship

Server fee sponsorship is enabled only when `FEE_SPONSOR_SECRET_KEY` is configured, and the per-invoice seller opt-in must also be set. The API accepts only a payer-signed transaction on the configured network with the current source sequence, valid source-account signatures, a future invoice-bounded time limit, the invoice text memo, the exact invoice payment and at most a matching payer trustline operation. Nested fee bumps, self-payments and other operations are rejected. The sponsor signs a fee-bump envelope but never submits it; the payer's client submits through Horizon.

`FEE_SPONSOR_MAX_FEE_STROOPS`, `FEE_SPONSOR_DAILY_BUDGET_STROOPS`, `FEE_SPONSOR_MAX_INVOICE_ATTEMPTS`, and `FEE_SPONSOR_MAX_CLIENT_DAILY` bound spend. Usage is persisted in memory without `DATABASE_URL` and in Postgres otherwise. The detailed health endpoint reports the sponsor's XLM balance and remaining daily budget; sponsorship logs include only the invoice ID and inner transaction hash.

## Error cases

| Condition | Result |
|---|---|
| Transaction not found on Horizon | Verification fails — transaction does not exist |
| No payment operation in transaction | Verification fails — malformed transaction |
| Memo does not match invoice memo | Verification fails — mismatch |
| Amount does not match invoice amount | Verification fails — mismatch (or partial payment) |
| Destination does not match invoice creator | Verification fails — wrong recipient |
| Invoice is past its `expiresAt` | Verification fails — `INVOICE_EXPIRED` (checked before Horizon) |
| Invoice already swept to `EXPIRED` | Verification fails — `INVOICE_EXPIRED` |
| Invoice is not expired and its status is not `PENDING` (for example, `PAID` or `CANCELLED`) | Verification fails — `INVOICE_NOT_PENDING` |
| Asset code does not match invoice asset | Verification fails — `ASSET_MISMATCH` |
| Credit asset issuer differs from `invoice.assetIssuer` | Verification fails — `ASSET_MISMATCH` |
| Credit asset payment or invoice records no issuer | Verification fails — `ASSET_MISMATCH` (fails closed) |
| Non-native payment against an `XLM` invoice | Verification fails — `ASSET_MISMATCH` |

## Horizon reference

- [Transaction resource](https://developers.stellar.org/docs/data/horizon/api-reference/resources/transactions)
- [Operations resource](https://developers.stellar.org/docs/data/horizon/api-reference/resources/operations)
- [Payment operation](https://developers.stellar.org/docs/learn/fundamentals/transactions/list-of-operations#payment)
