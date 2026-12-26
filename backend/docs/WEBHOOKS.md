# Webhooks: outbox, signatures and per-seller destinations

This document describes the persistent webhook system from issues #1257 and
#1258.

## Signature scheme v1

Every delivery request carries:

| Header | Value |
|---|---|
| `X-Quittance-Signature` | Backward-compatible comma-separated `sha256=<hex>` signatures over the raw body |
| `X-Quittance-Signature-V1` | Comma-separated list of `v1=<hex>` signatures over timestamp and raw body |
| `X-Quittance-Signature-Version` | `v1` |
| `X-Quittance-Event` | Event type (e.g. `invoice.paid`) |
| `X-Quittance-Event-Id` | Stable event UUID (same across retries and replay) |
| `X-Quittance-Attempt` | 1-based attempt number for this delivery |
| `X-Quittance-Timestamp` | Unix time in seconds used by the versioned signature |

Scheme `v1` computes `HMAC-SHA256(secret, `${timestamp}.${rawBody}`)` and
renders lowercase hex. For compatibility, deliveries also include the legacy
`sha256=` signature over the raw body in `X-Quittance-Signature`. The exact raw
request body bytes must be used for verification, not re-serialized JSON.
Receivers should reject timestamps too far from their clock when validating
the versioned signature.

During secret rotation both signature headers carry signatures made with the
current secret first and previous secret second:

```text
X-Quittance-Signature: sha256=<hex with current>,sha256=<hex with previous>
X-Quittance-Signature-V1: v1=<hex with current>,v1=<hex with previous>
```

The receiver accepts a delivery when any signature entry matches a secret it
holds. When the overlap window (`previousSecretExpiresAt`) passes, only the
current secret's signature is sent. A helper is exported as
`verifyWebhookSignature` from `src/services/webhook.service.ts`.

## Global operator webhook (`WEBHOOK_URL`) compatibility

The global operator webhook keeps the legacy `invoice.paid` payload fields so
existing receivers do not break. For `invoice.paid`, its body contains the
versioned envelope **and** the legacy flat fields at the top level:

```json
{
  "id": "<event uuid>",
  "type": "invoice.paid",
  "version": 1,
  "created_at": "2026-12-23T12:00:00.000Z",
  "data": { "invoice": { "...": "..." } },
  "invoiceId": "<invoice id>",
  "amount": 1.5,
  "asset": "XLM",
  "memo": "INV-1",
  "payer": "<payer public key>",
  "txHash": "<payment tx hash>"
}
```

Existing receivers that read `invoiceId`, `amount`, `asset`, `memo`, `payer` or
`txHash` continue to work, and the legacy `X-Quittance-Signature: sha256=<hex>`
value is still computed over the exact raw body. New receivers should read the
versioned envelope. Other event types sent to `WEBHOOK_URL` use the envelope
only. Per-seller destinations receive the envelope only.

## Event payloads (version 1)

Payload envelope:

```json
{
  "id": "<event uuid>",
  "type": "invoice.paid",
  "version": 1,
  "created_at": "2026-12-23T12:00:00.000Z",
  "data": { "invoice": { "...": "..." } }
}
```

Supported event types:

- `invoice.created`
- `invoice.partially_paid`
- `invoice.paid`
- `invoice.refunded`
- `invoice.expired`
- `invoice.voided`
- `invoice.uncollectible`

`webhook.test` is used only by the destination test endpoint. The invoice view
contains id, seller public key, amount, asset code/issuer, memo, description,
status, payment/refund hashes and timestamps, expiry, received amount and
payments. **Customer email and customer name are never included.** Payloads are
versioned in `backend/src/services/webhook-payloads.ts`; existing fields are
additive within a version.

## Outbox and delivery

- `webhook_outbox` rows are written in the same store step as the invoice
  transition for `markAsPaid` and `recordPayment` (a Postgres transaction;
  a single synchronous call in memory storage). Other transitions enqueue
  after their update.
- Each row stores `event_id`, type, raw payload, seller, optional invoice and
  destination id, status (`pending`, `leased`, `delivered`, `dead_letter`),
  attempt count, `created_at`, `next_attempt_at`, lease owner/expiry, last
  error and delivery/dead-letter timestamps.
- `webhook_attempts` stores one log row per attempt (number, time, outcome,
  status code, error, duration).
- The worker claims due rows with a lease: `FOR UPDATE SKIP LOCKED` on
  Postgres; a single-threaded claim loop in memory. Expired leases are resumed.
  Rows for the same invoice and destination are claimed in `created_at` order
  (earliest pending/leased row blocks later rows), preserving per-invoice
  ordering while a failed row retries.
- Retry delay is capped exponential backoff with jitter:
  `min(WEBHOOK_MAX_BACKOFF_MS, WEBHOOK_RETRY_BASE_MS * 2^(attempt-1))`, jitter
  in `[delay/2, delay]`. Once the next attempt would pass
  `WEBHOOK_RETRY_HORIZON_MS` after `created_at`, or `WEBHOOK_MAX_ATTEMPTS` is
  reached, the row becomes `dead_letter`.
- `event_id` stays the same across timeout retries and replay. A crash after
  the receiver accepted the POST but before the row was marked delivered leaves
  the lease to expire, so the row is retried with the same `event_id`, letting
  receivers de-duplicate.
- Payloads over `WEBHOOK_MAX_PAYLOAD_BYTES` are dead-lettered without a
  request.
- Redirects are never followed; any 3xx response is a failed attempt with
  `redirect_not_followed`.
- Each request has a hard wall-clock deadline (`WEBHOOK_TIMEOUT_MS`). When it
  fires, the transport destroys the request and response with error `timeout`,
  even if the receiver keeps dripping bytes or the socket stays busy. A slow
  receiver therefore cannot stall the outbox worker for other sellers.
- Response bodies are read with a strict byte cap
  (`WEBHOOK_MAX_RESPONSE_BYTES`, default 65536). Exceeding it destroys the
  connection and fails with `response_too_large`. The same deadline and byte
  cap apply to `POST /api/webhooks/destinations/:id/test`.
- The interval worker drains cleanly on `SIGTERM`/`SIGINT`: it stops claiming
  and waits for in-flight deliveries.

Configuration: `WEBHOOK_URL`, `WEBHOOK_SECRET` (global operator webhook),
`WEBHOOK_POLL_INTERVAL_MS`, `WEBHOOK_BATCH_SIZE`, `WEBHOOK_LEASE_MS`,
`WEBHOOK_TIMEOUT_MS`, `WEBHOOK_MAX_RESPONSE_BYTES`, `WEBHOOK_MAX_ATTEMPTS`,
`WEBHOOK_RETRY_BASE_MS`,
`WEBHOOK_MAX_BACKOFF_MS`, `WEBHOOK_RETRY_HORIZON_MS` (default 6 hours),
`WEBHOOK_MAX_PAYLOAD_BYTES`, `WEBHOOK_AUTO_DISABLE_FAILURES`,
`WEBHOOK_MAX_DESTINATIONS_PER_SELLER`, `WEBHOOK_SECRET_OVERLAP_SECONDS`.

## Delivery API (seller session)

All webhook administration endpoints require a bearer token from
`POST /api/auth/token`. The seller account is derived from that authenticated
session; request-supplied seller identifiers do not select or override scope.
Requests are limited to 60 per seller per minute across the webhook admin
endpoints. A limited request returns `429`, `Retry-After`, and `X-RateLimit-*`
headers.

- `GET /api/webhooks/deliveries` — list the seller's
  deliveries, newest first. Optional filters: `status`, `invoiceId`,
  `destinationId`, `limit`.
- `POST /api/webhooks/deliveries/:id/replay` —
  reset a `dead_letter` (or `delivered`) row to `pending` with attempt count 0
  and the same `event_id`. Other sellers get 404.

## Destination API (seller session)

- `POST /api/webhooks/destinations` — create a destination. Body: `url`,
  optional `description`, `eventTypes`, `enabled`. Returns the signing secret
  once (`secret`).
- `GET /api/webhooks/destinations` — list destinations; secrets are omitted.
- `PATCH /api/webhooks/destinations/:id` — update `url`, `description`,
  `enabled`, `eventTypes`, or rotate with `rotateSecret: true` and optional
  `overlapSeconds` (response includes the new secret once).
- `POST /api/webhooks/destinations/:id/rotate-secret` — rotate with optional
  `overlapSeconds`.
- `DELETE /api/webhooks/destinations/:id` — remove a destination.
- `POST /api/webhooks/destinations/:id/test` — send a signed `webhook.test`
  delivery.

A seller may hold at most `WEBHOOK_MAX_DESTINATIONS_PER_SELLER` destinations
(default 10). After `WEBHOOK_AUTO_DISABLE_FAILURES` consecutive failed attempts
a destination is disabled with `autoDisabledAt`; it stops receiving events and
test calls return `DESTINATION_DISABLED` until explicitly re-enabled with
`PATCH { enabled: true }`, which clears the marker and failure count. The
global operator webhook from `WEBHOOK_URL`/`WEBHOOK_SECRET` continues to
receive all events alongside per-seller destinations.

## SSRF and rebinding protection

`backend/src/services/webhook-url-guard.ts` validates destination URLs:

- `https` is required outside development (`NODE_ENV=development` or explicit
  `allowInsecureHttp` option); credentials in URLs are rejected.
- Loopback, private, link-local/metadata, CGNAT, multicast, reserved,
  documentation and unspecified ranges are blocked for IPv4 and IPv6,
  including IPv6-mapped IPv4 and NAT64 forms.
- Obfuscated IPv4 notations (decimal, octal, hex, short forms) are parsed and
  blocked when they map to blocked ranges.
- `localhost`, `*.localhost`, `*.local` and metadata hostnames are blocked.
- The API's own URL (`API_PUBLIC_URL`, `PUBLIC_URL`, `APP_URL`, `SELF_URL` and
  the request origin) is blocked.
- Hostnames are resolved once at validation; if any resolved address is
  blocked the URL is rejected. The chosen IP is stored as `pinnedIp` and
  delivery connects only to that IP while keeping the original `Host` header
  and TLS `servername`, so DNS changes after validation cannot redirect the
  request.

## Database

Tables are added to `db/schema.sql` and
`db/migrations/001_webhook_outbox_and_destinations.sql`:
`webhook_outbox`, `webhook_attempts` and `webhook_destinations`. `db/migrate.ts`
applies `schema.sql` and every file under `db/migrations/` in order.
