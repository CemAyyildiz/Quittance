# Assets for the Quittance MVP

Quittance is designed around the Stellar testnet MVP and keeps the initial payment experience simple. The default path is native XLM, with optional support for USDC when the asset is issued on testnet and configured consistently for the invoice.

## XLM-first MVP

- XLM is the recommended default asset for the first version of Quittance.
- The MVP should work with native Stellar payments on testnet without requiring a mainnet setup.
- Invoices and payment links should clearly indicate that XLM is the expected asset when that is the chosen path.
- XLM is the simplest option for demos because it does not depend on a custom issuer account.

## USDC on testnet

- Quittance uses `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` as its testnet USDC issuer.
- USDC can be supported for the MVP when it is issued on Stellar testnet.
- The expected asset should be identified by both its code and issuer account, for example: `USDC` with a valid testnet issuer account.
- The issuer account must be a testnet account and must be configured consistently for the invoice and the payment flow.
- The payment verification logic should treat USDC as a distinct asset from XLM and should verify the asset code plus issuer account, not only the amount.
- The same testnet asset/issuer pair should be used by the sender and the receiver to avoid ambiguity.

## Expectations for invoice setup

- If the invoice is meant for XLM, the payment instructions should refer to native XLM.
- If the invoice is meant for USDC, the invoice should state that the payment must use the configured testnet USDC issuer.
- The invoice should not assume a mainnet issuer address or a production-grade setup.
- For local demos and testnet validation, the chosen asset should be documented in the invoice or payment link so the payer knows what to send.

## Operational notes

- This documentation is for the MVP and testnet experience only.
- No mainnet configuration is required for the documented flow.
- The goal is to keep the asset model clear, predictable, and suitable for early testing and demos.

## Sponsored payer trustlines

Credit-asset invoices can opt in to reserve sponsorship. Enable the feature
on a persistent PostgreSQL backend using a dedicated Stellar account seed
in `SPONSORED_TRUSTLINE_SEED` and a comma-separated
`SPONSORED_TRUSTLINE_SELLERS` allowlist of seller account addresses.
Keep the sponsor seed server-side. The configured Horizon network must
match the signing network. The sponsor must have enough free reserve.

The payer asks for a sponsored trustline when the credit asset is absent.
The backend verifies the invoice, the payer and sponsor's account reserves,
and the issuer's authorization flag. The short-lived, partially signed
transaction contains begin sponsoring (sponsor), change trust (payer),
and end sponsoring (payer). Freighter signs this exact transaction.
The payer must still fund the new trustline with the invoice asset, then
submit the standard invoice payment. Sponsorship only covers the XLM
reserve. The invoice remains pending until the payment independently
passes its existing settlement checks.

Grants are capped at ten per sponsor per UTC day and one per payer per
UTC day. Pending signatures reserve capacity. The signing route requires
PostgreSQL so concurrent grants are serialized and caps survive restarts.
The payer is responsible for transaction fees. Without the configuration,
the application offers ordinary wallet guidance.

Run `cd backend && npx tsx scripts/list-trustline-sponsorships.ts --reconcile`
to list issued sponsorships and update their confirmed ledgers. The command
does read-only Horizon lookups and stores confirmations. Check that the
trustline is still sponsored by the listed account on Horizon before
preparing a separate revoke-sponsorship operation. The payer must be able
to carry its own reserve when sponsorship ends. Revocation is an explicit
operator action.

## Seller profiles

Seller settings live in the `seller_profiles` table (`db/schema.sql`). Existing
databases receive it from the versioned migration runner (`npm run db:migrate`
from `backend/`). To
import historical seller contact rows, set `quittance.stellar_network` to
`TESTNET` or `PUBLIC` in the migration session. Without `DATABASE_URL`,
profiles live in memory.

Open Settings, connect the seller wallet and sign in with the same seller
session the dashboard uses. Profile, Assets and Defaults are read and saved
for the signed-in account only. Credit assets are validated against the
configured network and identified by code and issuer. The create form
imports the browser's remembered asset on the first signed-in visit with no
profile. Profile changes apply to new invoices, and older invoices without a
written seller name can display the current profile name.
