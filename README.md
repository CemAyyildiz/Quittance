# Quittance

Invoice on Stellar. Get paid. Keep the proof.

Quittance helps freelancers create an invoice, accept payment via link or QR on Stellar, verify it on Horizon (memo + amount + destination), then **download or email payment proof**. Settlement stays on-chain. Quittance does not expose other people’s wallet identity or history.

**Sharp initial user:** freelancer invoicing a client in XLM/USDC on Stellar.

--

## What is shipped (v0.1 local / MVP)

| Capability | Status |
|------------|--------|
| Freighter wallet as identity (create + pay) | Done — no Google login gate |
| Create invoice + payment URL / QR | Done |
| Optional client email + Send invoice / Email proof (`mailto:`) | Done |
| Horizon-backed payment verify | Done (memo, amount, destination, asset) |
| Dashboard scoped to connected wallet | Done |
| Unmatched payment review | Done — seller scoped, paginated, with verified refunds, dismissals, and late-payment apply |
| Primary **Download Proof** CTA after paid | Done (PDF rendered by the API, deterministic, cached by digest) |
| Simulate-payment UI | Removed from demo UI (`ALLOW_SIMULATE=true` only on API) |
| Public hosted frontend | Live — see [`EVIDENCE.md`](./EVIDENCE.md) |
| Public API + filled testnet evidence pack | Phase D (API / tx / video still TBD in EVIDENCE) |
| Vercel Analytics + `/feedback` | Done (frontend) |
| Postgres persistence / SMTP / Gmail API | After demo (Phase E) |

Ship plan: [`PLAN.md`](./PLAN.md).

---

## How it works

1. Connect Freighter and create an invoice (optional client name/email)  
2. Share the payment URL or QR — or **Send invoice** if email is set  
3. Client pays on Stellar (Freighter, QR, or manual transfer with the memo)  
4. `POST /api/invoices/:id/verify` checks the tx on Horizon  
5. **Download Proof** (primary) or **Email Proof** (if client email exists)  

Identity is the **wallet**. Email is an **optional delivery channel**, not a login gate.

Payments that reach a seller but cannot settle an invoice appear in the seller dashboard with their reason and Stellar Explorer link. Entries are deduplicated by transaction hash and only visible to the receiving seller. No-memo payments are listed only when amount and asset identify exactly one pending invoice. Sellers can verify an on-chain refund, dismiss an entry with a note, or apply a recorded late payment when it exactly matches an eligible invoice balance.

### Payment QR and copy behavior

On the invoice detail and pay pages, Quittance shows labeled QR codes:

| Label | Payload | Use |
|-------|---------|-----|
| **Payment link** | HTTPS URL to `/pay/:id` | Browser checkout; copy/share this URL |
| **SEP-0007 wallet payment** | `web+stellar:pay?…` URI | Compatible Stellar wallets pre-fill pay fields |
| **SEP-0007 transaction request** | `web+stellar:tx?…` URI with `replace`, `callback` | Wallets sign the invoice payment and post it to the callback |

Copy actions always place the URL or URI on the clipboard — never a PNG `data:` URL. The API also returns legacy `qrCode` / `stellarQrCode` image fields for older clients; the UI generates QR SVGs from `paymentUrl`, `stellarPaymentUri` and `stellarTxUri` instead.

### Signed SEP-7 requests and callback

When the backend has `SEP7_SIGNING_SECRET` and an origin domain (`SEP7_ORIGIN_DOMAIN`, or the host of `FRONTEND_URL`), `web+stellar:` URIs carry `origin_domain` and a SEP-7 `signature` over the encoded payload. Signing is skipped cleanly when either value is missing. The frontend serves `/.well-known/stellar.toml` with `NETWORK_PASSPHRASE` and `URI_REQUEST_SIGNING_KEY` from `NEXT_PUBLIC_SEP7_SIGNING_KEY` (CORS `*`).

The `tx` request prebuilds the invoice payment with the memo and invoice expiry, leaves source account and sequence to the wallet via SEP-7 `replace`, and sets `callback=url:<API_PUBLIC_URL>/api/sep7/callback/:invoiceId`. `POST /api/sep7/callback/:invoiceId` accepts the wallet-signed envelope (form field or JSON `xdr`), rejects fee bumps and envelopes that are not exactly this invoice payment, submits through Horizon, and settles the invoice. It is idempotent per transaction hash and rate-limited per invoice.

---

## Stack

| Layer | Tech |
|-------|------|
| Frontend | Next.js 14, TypeScript, Tailwind, Freighter |
| Backend | Express, TypeScript; one app factory and one `server.ts` entry point; storage selected by `DATABASE_URL` |
| Chain | Stellar testnet / public via Horizon |
| Later | PostgreSQL full server (not required for v0.1) |

---

## Requirements

- Node.js 18+
- [Freighter](https://www.freighter.app/) for wallet flows — see [Freighter docs](https://docs.freighter.app/)
- Stellar testnet account for real payments ([Laboratory](https://laboratory.stellar.org/#account-creator?network=test))

PostgreSQL and Redis are **not** required for the MVP path below.

### Database migrations (Postgres)

Schema changes live in `db/migrations/*.sql` and are applied with a versioned,
checksummed runner (from `backend/`, with `DATABASE_URL` set):

```bash
npm run db:migrate              # apply pending migrations
npm run db:migrate -- --status  # show applied / pending / drifted files
npm run db:migrate -- --dry-run # list what would be applied without writing
npm run db:seed                 # load db/seed.sql
```

Each file runs in one transaction and is recorded in `schema_migrations` with
its SHA-256 checksum. A session advisory lock serialises concurrent runners.
If an already-applied file changed, the runner aborts before writing anything.

The committed files reproduce the current schema (`db/schema.sql` plus the
statements the invoice store runs on first use) and are guarded, so the first
run on a database the API already uses only records them. The API still
prepares its own tables at startup and does not require the runner. Add a new
file for every schema change (`YYYYMMDD_description.sql`, without `BEGIN` /
`COMMIT`), never edit an applied one, and mirror the change in
`db/schema.sql`.

---

## Local development stack

Install Docker with Compose v2, then run `make dev`. The stack starts
Postgres, Stellar Quickstart, the backend and frontend. It applies the
database schema before starting the API. The frontend is at
`http://localhost:3000` and hot reload is enabled in both apps.

Run `make dev-seed` in a terminal to create local Stellar accounts,
fund the payer in the test credit asset, and seed pending, paid, expired,
cancelled, uncollectible, partially paid and refunded invoices. Copy a
printed local seed to the **Development wallet seed** field in the UI.
The wallet only runs when enabled on a development build served on
loopback with `NEXT_PUBLIC_STELLAR_NETWORK=LOCAL`.

Use `QUITTANCE_FRONTEND_PORT`, `QUITTANCE_BACKEND_PORT` and
`QUITTANCE_STELLAR_PORT` to choose different host ports before running
`make dev`. Run `make dev-smoke` for one real local payment and
`make dev-down` to stop services. Pass `VOLUMES=1` to also reset the
local data and dependencies. `make check` runs the backend, frontend
and example contract checks used by CI after dependencies are installed.

## Quick start (MVP)

### Backend

```bash
cd backend
npm install
cp env.mvp.example .env
npm run dev
```

- API: `http://localhost:3001`  
- Health: `http://localhost:3001/api/health`  
- In-memory storage resets when the process restarts  

Optional: set `ALLOW_SIMULATE=true` in `.env` only for local fake payments (not for demos).

### Frontend

```bash
cd frontend
npm install
cp .env.example .env.local
npm run dev
```

App: `http://localhost:3000`

### Frontend e2e tests

```bash
cd frontend
npx playwright install
npm run test:e2e
```

### Env reference

- Backend: `backend/env.mvp.example`  
- Frontend: `frontend/.env.example`

Set `FRONTEND_URL` on the backend to match the frontend origin (CORS).

---

## Deploy frontend (Vercel)

Owner deploys the frontend (dashboard or CLI). Step-by-step: **[`deploy/vercel.md`](./deploy/vercel.md)**. CORS checklist: [`deploy/wire-cors.md`](./deploy/wire-cors.md).

1. Import the GitHub repo in [Vercel](https://vercel.com) (or `vercel` from `frontend/`).  
2. Set **Root Directory** to `frontend`.  
3. Framework preset: Next.js (see `frontend/vercel.json`).  
4. Add environment variables (Production):

| Variable | Example |
|----------|---------|
| `NEXT_PUBLIC_API_URL` | `https://api.yourdomain.com/api` |
| `NEXT_PUBLIC_STELLAR_NETWORK` | `TESTNET` |
| `NEXT_PUBLIC_HORIZON_URL` | `https://horizon-testnet.stellar.org` |
| `NEXT_PUBLIC_APP_URL` | `https://YOUR-APP.vercel.app` |
| `NEXT_PUBLIC_USE_MOCK` | `false` |
| `NEXT_PUBLIC_SEP7_SIGNING_KEY` | public key matching backend `SEP7_SIGNING_SECRET` (optional) |

5. Deploy. Set VPS `FRONTEND_URL` to this Vercel origin (exact, no trailing slash), restart the API, confirm CORS.

Template: `frontend/.env.example`.

---

## Deploy backend MVP (VPS)

The backend uses `src/app.ts` for route registration and `src/server.ts` as its sole runtime entry point. It selects PostgreSQL when `DATABASE_URL` is set and in-memory storage otherwise. For long-running payment and expiry jobs, use a VPS or Render service rather than a serverless Vercel function.

Full runbook (clone, `.env`, systemd, nginx/TLS, CORS wire-up): **[`deploy/vps/README.md`](./deploy/vps/README.md)**.

Templates: [`deploy/vps/quittance-api.service`](./deploy/vps/quittance-api.service), [`deploy/vps/nginx-quittance-api.conf`](./deploy/vps/nginx-quittance-api.conf), [`backend/env.mvp.example`](./backend/env.mvp.example).

| Variable | Value |
|----------|--------|
| `NODE_ENV` | `production` |
| `PORT` | `3001` (behind nginx) |
| `STELLAR_NETWORK` | `TESTNET` |
| `STELLAR_HORIZON_URL` | `https://horizon-testnet.stellar.org` |
| `HORIZON_MAX_LEDGER_AGE_SECONDS` | `60` (allowed: 5–3600) |
| `FRONTEND_URL` | `https://YOUR-APP.vercel.app` (exact frontend origin) |
| `SEP7_SIGNING_SECRET` | Stellar secret seed for SEP-7 URI signing (optional) |
| `SEP7_ORIGIN_DOMAIN` | `YOUR-APP.vercel.app` (optional; defaults to `FRONTEND_URL` host) |
| `ALLOW_SIMULATE` | `false` |

### After API is live

1. Public URL e.g. `https://api.yourdomain.com` must serve `GET /api/health`.  
2. Set frontend `NEXT_PUBLIC_API_URL` to `https://api.yourdomain.com/api` and redeploy Vercel.  
3. Confirm CORS: browser call from the Vercel origin to the API succeeds.

**Note:** In-memory means process restarts clear all invoices. Fine for a short demo; document this for reviewers.

`GET /api/health/detail` includes Horizon ledger sequences, their gap, close time, and age. It returns HTTP 503 when ledger age exceeds `HORIZON_MAX_LEDGER_AGE_SECONDS` (default 60 seconds). Invoice expiry and payment settlement pause when Horizon freshness is stale or unknown. A recently submitted transaction can return HTTP 202 with `Retry-After: 2` while Horizon ingests it; the payment page retries verification for up to 30 seconds.

Legacy [`backend/render.yaml`](./backend/render.yaml) is unused for this path.

---

## Demo & evidence

Reviewer pack: **[`EVIDENCE.md`](./EVIDENCE.md)** (URLs, testnet tx hashes, recording, tech note).

| Item | Status |
|------|--------|
| Public frontend URL | https://quittance-eosin.vercel.app (see `EVIDENCE.md`) |
| Public API health | See `EVIDENCE.md` (Cloudflare tunnel → VPS MVP) |
| Testnet tx hashes | Fill in after real Freighter pays (D5; target 10+) |
| Screen recording | Fill in after demo recording (D5) |
| Feedback / analytics | `/feedback` + Vercel Analytics |

Run locally with the shared entry point: `backend` → `npm run dev`, `frontend` → `npm run dev`.

---

## Project layout

```
backend/     Express API — app factory in src/app.ts, runtime entry in src/server.ts
frontend/    Next.js app
deploy/      Vercel handoff + VPS systemd/nginx + CORS checklist
db/          Postgres schema (post-demo)
contracts/   Soroban helper crates
docs/        Product and operator docs
PLAN.md      Product & delivery plan
ROADMAP.md   Short commit checklist
EVIDENCE.md  Public demo URL + testnet evidence (reviewer one-pager)
```

---

## License

MIT — see [`LICENSE`](./LICENSE).
