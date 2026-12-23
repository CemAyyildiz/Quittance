# invoice_escrow

Soroban contract that holds a token payment for one invoice key until it is
released to the seller or refunded to the payers.

- `create(seller, invoice_key, token, amount, expires_at, hold_secs, quorum)`
  opens an escrow. The seller authorizes the call.
- `fund(payer, invoice_key, amount)` adds a contribution. Partial funding is
  allowed up to `amount`; at most `MAX_CONTRIBUTORS` (32) distinct payers.
- `release(invoice_key)` pays the seller once the escrow is fully funded and
  the hold period has passed.
- `refund(invoice_key)` returns every contribution. The seller authorizes it.
- `reclaim(payer, invoice_key)` lets a payer take back a contribution after
  expiry when the escrow was never fully funded.
- `cancel(invoice_key)` closes an unfunded escrow.
- `set_quorum(invoice_key, quorum)` changes the quorum contract while nobody
  has funded the escrow yet.
- `extend_ttl(invoice_key)` extends the escrow record and its contribution
  entries.

## Confirmation quorum

When `quorum` is set, `release` and `refund` also require the
`confirmation_quorum` contract at that address to report the action as
confirmed. The action descriptor carries this escrow contract's address, the
invoice key, the action kind and the amount, so a confirmation given for one
escrow contract does not count for another. The escrow calls the quorum
contract through its own client interface (`src/quorum.rs`) and does not link
its code.
