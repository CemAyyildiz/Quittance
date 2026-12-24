# Payment proof fields

A *quittance* is the payment proof Quittance produces for every verified on-chain Stellar payment. The proof is the product: it belongs to the **invoice creator (the owner)** and is the record they keep for tax, accounting, or client handoff. Quittance deliberately scopes the proof so other wallet owners are not identified, named, or doxxed.

This page documents the field set, its source, and the owner-proof principle. Field semantics and the on-chain checks that produce a verified proof are defined in [`docs/VERIFY.md`](./VERIFY.md). Architectural context (why we never infer wallet identity) is in [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md) and [`PLAN.md`](../PLAN.md) §4.

## Fields

The proof document for a single payment contains the following fields. Each field is sourced from the on-chain Stellar transaction, the invoice record the owner created, or the runtime configuration of the verifier.

| Field | Description | Source |
|---|---|---|
| **Invoice ID** | Unique identifier of the invoice; matches the URL slug on `/pay/[id]`. | Invoice record (owner-created) |
| **Amount** | Payment value in the smallest unit of the asset (stroops for XLM, equivalent units for issued assets). Verify normalises to 7 decimal places before comparison. | Stellar `payment.amount` |
| **Asset** | Asset code plus, for non-native assets, the issuing account. Issued assets are identified by `code:issuer`, never by code alone, to avoid ambiguity. | Stellar `payment.asset_type`, `asset_code`, `asset_issuer` |
| **Memo** | The transaction memo the payer attached. This is how Quittance links an on-chain payment to a specific invoice; type and value must match exactly. | Stellar `transaction.memo` |
| **Destination** | The Stellar account that received the payment — the invoice creator's wallet. Confirms funds reached the seller, not a third party. | Stellar `payment.to` |
| **Transaction hash (tx)** | The Stellar transaction hash; the immutable proof entry. Doubles as a unique receipt id and as a one-click link to the network explorer. | Stellar `transaction.hash` |
| **Network** | The Stellar network on which the payment was verified (e.g. `TESTNET` or `PUBLIC`). The same field appears on the explorer link so a reader can tell where to look. | Runtime configuration |
| **Paid at** | Timestamp recorded for the verified payment. | Set on the invoice when verify succeeds against Horizon |
| **Parties** | Wallets involved in the payment. The receiver is the seller's own wallet (they recognise themselves). The sender appears as a raw Stellar public key — Quittance never infers, looks up, or attaches a real-world identifier to it. | Stellar `payment.from` / `payment.to` |
| **Description** (optional) | Line item the seller attached at invoice creation (e.g. "Logo design — revision 2"). Repeats verbatim what the seller typed. | Invoice record (owner-supplied) |
| **Seller metadata** (optional) | Seller name/email the seller added to their own invoice for their bookkeeping. Appears because the seller typed it; not because Quittance inferred it. | Invoice record (owner-supplied) |

## What is deliberately not in the proof

The proof **does not** include — and Quittance does not collect — any of the following:

- A real-world name or email for the payer (client). Quittance does not infer, look up, or attach off-chain identity to the payer's Stellar public key.
- Phone numbers, legal-entity identifiers, IP addresses, device fingerprints, or KYC data for any other wallet.
- A "reputation" score, prior-invoice count, or inferred identity for any wallet other than the owner's. Inferring who owns another wallet is not part of the product ([`PLAN.md`](../PLAN.md) §1).
- Cross-invoice history for any wallet other than the owner's. The dashboard and stats are wallet-scoped ([`PLAN.md`](../PLAN.md) §4 / [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md)).
- Any token, signed attestation, or off-chain record that could be used to doxx another wallet owner.

## Owner-proof principle

- **A quittance is the owner's record** of an invoice they themselves created.
- **The owner's identity** (their Freighter wallet, optional seller name, optional seller email) is theirs to add and to disclose.
- **The payer's identity, as far as the proof goes, is a Stellar public key.** Quittance never infers, looks up, or attaches a real-world name, email, or other off-chain identifier to the payer's wallet. The only sender data Quittance writes from verify is `payerPublicKey` — taken directly from the Stellar operation.
- **Wallet-scoped privacy.** The dashboard shows only the connected `sellerPublicKey`'s invoices; other sellers' invoices are never listed.

Seller-typed `customerName` / `customerEmail` on an invoice are the seller's own bookkeeping (notes about who the invoice is for). They are seller-supplied, not data Quittance collects, and they are not part of the on-chain verified record.

The browser invoice CSV export (`generateInvoiceCSV`) includes columns for `Seller Name`, `Seller Email`, `Customer Name`, `Customer Email`, `Payer Name`, and `Payer Email`. These CSV columns repeat seller-typed invoice fields from the invoice the seller created (with `Payer Name` and `Payer Email` populated only when those optional fields are already present on the invoice). The verify process does not look up a payer name or email.

This matches the product thesis: settlement stays on-chain, the proof goes to the owner, and other people's wallet history stays private.

## Download filename

When the owner downloads a paid proof PDF, the browser filename is built as `invoice-proof-{invoice-number}-{UTC-paid-date}.pdf`. If the invoice has no number, the invoice id is used instead. The filename never includes the customer email or a full Stellar public key. Unpaid invoices do not offer this download. PDF body fields are unchanged by the naming rule.

## Proof PDF

The proof document is rendered by the API from its stored invoice, not by the browser (issue #1262), so every download of the same invoice state is the same file.

- **Route:** `GET /api/invoices/:id/proof.pdf`, for paid and refunded invoices. A simulated payment (`ALLOW_SIMULATE`) has no transaction and therefore no proof (409 `PROOF_NOT_AVAILABLE`).
- **Who can download it:** the owning seller (signed-in seller session, `Authorization: Bearer`), or anyone holding a signed link the seller created with `POST /api/invoices/:id/proof-link` (7 days by default, at most 30). An expired link answers 410, a tampered or foreign one 403. A link never shows the seller's or the customer's email.
- **Customer email:** printed only when the seller asks for it with `includeCustomerEmail=true`.
- **Contents:** every field in the table above as selectable text, the receipt digest (`Quittance/ReceiptHash/v1/STELLAR`, the value anchored on chain), the network, the explorer and verification links, a QR code for the verification link, line items, every payment of a partially paid invoice, the refund, and the anchoring transaction.
- **Deterministic bytes:** metadata dates come from the invoice (paid at, refunded at), never the render time, and the file contains no random identifiers. The response carries the file's SHA-256 in `X-Content-SHA256` and `Repr-Digest`, and as a strong `ETag`; `If-None-Match` answers 304.
- **Caching:** files are cached by invoice, receipt digest and a hash of everything the document shows. Recording a refund or an anchor drops the invoice's cached files.
- **Bounded rendering:** worker threads with a heap limit and a timeout (`PROOF_PDF_CONCURRENCY`, `PROOF_PDF_QUEUE`, `PROOF_PDF_TIMEOUT_MS`, `PROOF_PDF_MAX_HEAP_MB`). When they are saturated the API answers 503 with `Retry-After`.
- **Font:** DejaVu Sans, embedded as a subset (`backend/assets/fonts`, licence alongside). It covers Latin, Greek, Cyrillic, Armenian and Georgian; right-to-left scripts are not reordered, and CJK characters are not covered.

## Verifying the field set

Field semantics and the exact comparison rules for memo, amount, destination, and asset are defined in [`docs/VERIFY.md`](./VERIFY.md). A quittance is only produced after the backend's verify call confirms each on-chain field matches the invoice against Horizon. Asset-specific guidance (XLM-first MVP, testnet USDC) is in [`docs/ASSETS.md`](./ASSETS.md).

## Merkle batch anchoring proof format

A seller can anchor many paid invoices under one 32-byte Merkle root with a
single `anchor_batch(seller, root, leaf_count)` transaction. Each invoice
stores the root, its leaf index, the leaf count and its sibling proof, so an
external verifier can check inclusion with only public data.

### Leaf value

A leaf is the **canonical receipt digest** for one invoice, exactly the digest
the fields table above describes and the contract recomputes in
`anchor_receipt`. It is not the raw invoice id or a hash of the JSON invoice.

### Hashing and domain separation

```
leafHash  = SHA256(0x00 || leaf)
nodeHash  = SHA256(0x01 || left || right)
```

The one-byte prefixes are mandatory. They stop a caller from passing an
internal node value where a leaf is expected: `leafHash(x)` and
`nodeHash(a, b)` can never collide by construction.

### Ordering, pairing and odd trees

- The backend sorts leaf digests ascending by their raw 32 bytes before
  building the tree. This is the same deterministic ordering convention used
  by `settlement_batch_id`.
- Leaves are paired left to right: `(0,1)`, `(2,3)`, ...
- When a level has an odd number of nodes, the last node is duplicated and
  hashed with itself: `nodeHash(last, last)`.
- Child order is fixed: the even-positioned child is `left`, the odd-positioned
  one is `right`. `nodeHash` is order-dependent.
- A one-leaf tree has `leafHash(leaf)` as its root and an empty proof.
- Duplicate digests are valid tree input. The backend API rejects duplicates
  inside one batch, because one digest would otherwise identify two invoices
  unambiguously. A digest can belong to at most one invoice and one batch.

### Leaf indexing and proof encoding

`index` is the zero-based position in the sorted leaf list. A proof is the
list of sibling hashes from the leaf level up to the level below the root, each
as 32 raw bytes. Verification starts with `current = leafHash(leaf)` and, for
each sibling at position `i`:

```
if index is even: current = nodeHash(current, sibling)
if index is odd:  current = nodeHash(sibling, current)
index = index >> 1
```

The proof is valid when the final `current` equals the stored root and
`0 <= index < leaf_count`. The contract rejects a proof longer than
`MAX_PROOF_LEN` (32) with `ProofTooLong` and returns `false` for a wrong root,
leaf, index or proof. Verification writes no storage and remains available
while the contract is paused.

### Required metadata

A verifier needs:

- `seller` (the anchor owner; batch entries are keyed by `(seller, root)`);
- `root` (32 bytes, hex);
- `leaf_count` (positive `u32`);
- `leaf` (the canonical receipt digest, 32 bytes);
- `index` (zero-based, `< leaf_count`);
- `proof` (zero or more 32-byte siblings).

The backend returns these from `GET /api/invoices/:id/anchor-proof`.

### Independently verifiable example

Three leaves (raw hex):

```
leaf0 = 0000000000000000000000000000000000000000000000000000000000000001
leaf1 = 0000000000000000000000000000000000000000000000000000000000000002
leaf2 = 0000000000000000000000000000000000000000000000000000000000000003
```

The sorted order is `leaf0, leaf1, leaf2`. The tree has levels:

```
L0 = [ leafHash(leaf0), leafHash(leaf1), leafHash(leaf2) ]
L1 = [ nodeHash(L0[0], L0[1]), nodeHash(L0[2], L0[2]) ]
L2 = [ nodeHash(L1[0], L1[1]) ]  = root
```

Result:

```
root = 77adc9754dec55d3fe4522dd760860d4cccdc2c0ec3fa12ad6a65c65099f6097

index 0 proof = [
  58cc2f44d3a27866874701fbad573da9ad1cfd88fa3145531c822f20a58beea1,
  73c74326d89f97dc8d489bb88553a6a0cc2f2ca407fc79a53c58289afe3229f5
]
index 1 proof = [
  1fd4247443c9440cb3c48c28851937196bc156032d70a96c98e127ecb347e45f,
  73c74326d89f97dc8d489bb88553a6a0cc2f2ca407fc79a53c58289afe3229f5
]
index 2 proof = [
  d9cf8add8675a1b25627d7b0ec33bc177cb3930b0b6e995d79c386b980b2f4d6,
  0971c8a1ce81287ccbc95aa4f171a5f807fb13ea2118f56b99769459a64906ad
]
```

The same vectors are generated into `testdata/merkle-vectors.json` and
asserted by both `contracts/quittance_receipt_hash/tests/batch.rs` and
`backend/tests/merkle-anchor.test.ts`, so an external implementation can check
itself against the reference before relying on a proof.
