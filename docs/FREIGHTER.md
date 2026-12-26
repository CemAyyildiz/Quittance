# Freighter Wallet Guide

## Overview

[Freighter](https://freighter.app/) is a non-custodial browser extension wallet for the Stellar network, developed by the Stellar Development Foundation. It stores your keys locally in the browser and signs transactions without exposing your secret key to any website.

In Quittance, Freighter serves as the user's wallet identity. You use it to create invoices (as a seller) and to pay invoices (as a payer). The application never sees or stores your private keys; all signing happens inside the extension.

## Installation

Install Freighter from the official sources:

- [Chrome Web Store](https://chromewebstore.google.com/detail/freighter/bcacfldlkkdogcmkkibnjlakofdplcbk)
- [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/freighter/)
- [Freighter official website](https://freighter.app/)

Refer to the [official Freighter documentation](https://docs.freighter.app/) for detailed setup instructions.

## Connecting

1. Install the Freighter extension for your browser.
2. Create a new wallet (or import an existing one using your recovery phrase).
3. Unlock Freighter by entering your password.
4. Open Quittance and click the connect button. Freighter will prompt you to approve the connection.
5. Once approved, your Stellar public key is shared with Quittance and you are ready to use the application.

## Identity

Your connected Freighter wallet is your identity in Quittance:

- **Creating invoices** — When you create an invoice, your wallet's public key is recorded as the seller. The invoice directs the payer to send the payment to this account.
- **Paying invoices** — When you pay an invoice, the wallet you use to sign the payment transaction identifies you as the payer.

The same wallet can be used for both roles. You can also switch between multiple wallets by disconnecting and reconnecting a different account.

## Seller sign-in (including multisig accounts)

Seller sessions are opened with a SEP-10 style challenge. The wallet never sends a secret key to Quittance.

1. Request a challenge for the seller account: `GET /api/auth/challenge?account=G...`.
2. Sign the returned transaction XDR in Freighter (or another Stellar wallet).
3. Exchange the signed XDR: `POST /api/auth/token` with `{ "transaction": "<signed XDR>" }`.
4. Send the returned token as `Authorization: Bearer <token>` on later seller requests. `GET /api/auth/session` echoes the authenticated account.

Accounts that use several signers follow the same sequence, with extra signatures collected on the **same** challenge envelope:

1. Any current ed25519 signer of the account signs the challenge.
2. `POST /api/auth/token` is attempted. If the combined weight is below the account's medium threshold, the API responds with `code: INSUFFICIENT_SIGNER_WEIGHT` and the required and provided weights. The challenge stays open.
3. Additional signers add their signatures to that same XDR before it expires (5 minutes). Each signer signs once; a repeated signature, or one from a key that is not a signer of the account, is rejected.
4. The client posts the envelope again. The ledger signer set and thresholds **at exchange time** decide the result.
5. When the medium threshold is met, the session is issued for the account.

Notes for multisig accounts:

- A master key whose on-ledger weight is `0` cannot open a session by itself.
- Pre-authorized transaction (`T...`) and hash(x) (`X...`) signers are ignored for weight.
- An account that is not yet funded on the ledger can still sign in with its master key.
- If Horizon is unreachable during exchange, the API returns `503` and does not fall back to master-key verification.

## Troubleshooting

### Wallet not detected

Ensure Freighter is installed and unlocked. If the extension is installed but not detected, try refreshing the page. Check that the extension is enabled in your browser's extension manager.

### Wallet locked

Freighter must be unlocked before Quittance can read your public key or sign transactions. Open the extension and enter your password.

### Wrong network selected

Quittance's network badge uses the `NEXT_PUBLIC_STELLAR_NETWORK` environment variable to show the network it expects. When this variable is unset or empty, the badge shows TESTNET; when it is set to `PUBLIC`, the badge shows PUBLIC. Make sure the network selected in Freighter matches the network shown in the badge.

### Permission request dismissed

If you accidentally dismiss the Freighter connection prompt, click the connect button again in Quittance to trigger a new request.
