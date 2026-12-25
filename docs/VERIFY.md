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

## SEP-7 payment requests and callback

Invoices expose two SEP-7 URIs:

- **`web+stellar:pay`** (`stellarPaymentUri`) pre-fills destination, amount, asset and memo. When the backend has `SEP7_SIGNING_SECRET` and an origin domain (`SEP7_ORIGIN_DOMAIN` or the `FRONTEND_URL` host), the URI also carries `origin_domain` and a `signature`. The signature is over the SEP-7 payload: 35 zero bytes, byte 36 = `0x04`, then `stellar.sep.7 - URI Scheme` + the URI without `&signature=`. The memo is signed in its percent-encoded form. Wallets verify the signature against `URI_REQUEST_SIGNING_KEY` in `https://<origin_domain>/.well-known/stellar.toml`; the frontend serves that file with `Access-Control-Allow-Origin: *`.
- **`web+stellar:tx`** (`stellarTxUri`) carries a prebuilt payment transaction (one payment operation, invoice memo, max time = invoice expiry), `replace=sourceAccount:SRC,seqNum:SEQ;…` so the wallet fills the payer account and current sequence, and `callback=url:<API_PUBLIC_URL>/api/sep7/callback/:invoiceId`.

`POST /api/sep7/callback/:invoiceId` accepts the wallet-signed envelope as a form field `xdr` (the SEP-7 callback) or JSON (`xdr`, `signed_envelope_xdr`, `signedXdr`, `signedEnvelopeXdr`). It applies the sponsored-envelope rules before submission:

- the envelope is a regular transaction (a fee bump is rejected) with one payment operation and no operation-level source override;
- the payment destination, asset (code + issuer for credit assets), amount (the remaining invoice amount) and text memo match the invoice;
- the source is not the invoice seller and signs the transaction hash for the configured network;
- time bounds are present, `minTime <= now`, `maxTime > now` and `maxTime` is no later than `expiresAt`.

The validated envelope is submitted through the Horizon client and the invoice is settled from the result (partial payment if below the total). Repeating the same transaction hash returns the recorded invoice with `replayed: true` and does not submit again; the same hash on another invoice is `TX_HASH_ALREADY_USED`. The route uses the per-invoice verify rate limit. A payment submitted directly by the wallet (ignoring the callback) still settles through `POST /api/invoices/:id/verify`.

## Invoice expiry

Every invoice carries an `expiresAt`. On the MVP path (`server-mvp.ts`) expiry is enforced in two places:

- **A periodic sweep.** `markExpiredInvoices()` runs every 60 seconds — the same cadence the Postgres path uses in `payment-monitor.service.ts` — transitioning past-due `PENDING` invoices to `EXPIRED`. Reads (`GET /api/invoices/:id`, the list, and stats) sweep as well, so a lookup made a second after expiry cannot report a stale `PENDING` while waiting for the next tick.
- **A settlement guard.** `POST /api/invoices/:id/verify` decides expiry *before* contacting Horizon: a stale invoice is not settleable whatever the chain says, so there is no reason to spend the round trip.

An invoice is expired once `expiresAt` is strictly in the past, matching the storage sweep; an invoice verified at exactly `expiresAt` is still settleable. A past-due invoice returns `INVOICE_EXPIRED` whether or not the sweep has reached it yet, so the answer does not depend on sweep timing.

An `expiresAt` value that cannot be parsed is not treated as expired.

## Refunds

`POST /api/invoices/:id/refund` verifies one successful payment (or one unconditional claimable balance) from the invoice seller to the recorded payer. The transaction memo must be a text memo equal to the invoice refund reference, `QRF-` plus the first 24 hex characters of `SHA-256(invoiceId)` (28 ASCII bytes). It can never equal the invoice memo, so a refund is not mistaken for a payment. Partial refunds accumulate per payment until the refunded total equals the invoice amount; the status is `PARTIALLY_REFUNDED` until then and `REFUNDED` after it. A repeated refund transaction hash returns the recorded result without changing totals.
## Claimable-balance payments

When the seller cannot receive the asset yet (no trustline, or an unfunded account), the payer can create a claimable balance instead. `POST /api/invoices/:id/claimable/verify` takes the transaction hash of the creation, the claim or the reclaim.

### Accepted claimant structure

A creation settles the invoice only when all of these hold:

- The transaction is successful and holds exactly one `create_claimable_balance` operation.
- The payer is the operation source (or the transaction source) and is not the seller.
- The asset is the invoice asset: `native` for XLM, else `CODE:ISSUER` with the invoice issuer.
- The amount equals the full remaining amount of the invoice.
- The transaction memo is a text memo equal to the invoice memo, and the ledger close time is within the invoice expiry.
- There are exactly two claimants:
  - the seller, with an `unconditional` predicate;
  - the payer, with a `not { abs_before_epoch }` predicate whose time is the invoice `expiresAt` plus a 30-day grace period.

A payer claimant with an unconditional predicate is rejected: the payer could take the funds back at once. A third claimant is rejected. The backend derives the balance id from the transaction and stores it in `claimableBalanceId`; the invoice moves to `CLAIMABLE` and `receipts` (proofs) are not offered yet.

### Claim and reclaim

- **Seller claim.** A `claim_claimable_balance` operation for the stored balance id, sourced by the seller, moves the invoice to `PAID` and records `claimTxHash`. It needs the seller session, because only the seller may report their own invoice as paid.
- **Payer reclaim.** The same operation sourced by the payer is accepted only at or after `claimableReclaimAt` (invoice expiry plus the 30-day grace). The invoice then moves to `EXPIRED` with `claimableReclaimedAt` set.
- Any other source, or a balance id that belongs to another invoice, is rejected.

| Condition | Result |
|---|---|
| Invoice is not `PENDING` for a creation | `CLAIMABLE_MISMATCH` (400) |
| Payer predicate is unconditional or has the wrong time | `CLAIMABLE_MISMATCH` (400) |
| Third claimant, wrong asset, wrong amount or wrong memo | `CLAIMABLE_MISMATCH` (400) |
| Claim before the grace period ends | `CLAIMABLE_NOT_RECLAIMABLE` (400) |
| Claim from an account that is not a claimant | `CLAIMABLE_SOURCE_MISMATCH` (400) |
| Seller claim without a seller session | `SELLER_SESSION_REQUIRED` (401) |
| Reclaim for an invoice with no waiting balance | `CLAIMABLE_NOT_PENDING` (409) |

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
