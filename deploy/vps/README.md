# Quittance MVP API — VPS runbook

Self-host the shared Quittance backend. `src/app.ts` creates the Express app; `src/server.ts` is the only runtime entry point. `npm run build` emits `dist/server.js`, and `npm start` runs it. Set `DATABASE_URL` to use PostgreSQL; leave it unset to use in-memory storage.

## Deployment targets

| Target | Entrypoint | Background jobs (expiry sweep, payment monitor) |
|--------|------------|--------------------------------------------------|
| VPS + systemd (this guide) | `node dist/server.js` | Supported: the process is long-lived |
| Render web service (`backend/render.yaml`) | `npm start` | Supported on a plan that does not sleep the service |
| Vercel (`backend/vercel.json`) | `dist/server.js` as a function | **Not supported**: a serverless function cannot keep timers running, so invoices are neither expired nor matched to payments in the background, and its in-memory store does not persist between invocations. Use it only to try the read and create endpoints. |

`backend/` is self-contained: CI copies only that directory to a temporary location, runs `npm ci && npm run build`, starts `dist/server.js` and probes `/api/health`. Anything the server needs from elsewhere in the repository must be generated into `src/generated/` by `scripts/generate-runtime-files.mjs`.

## Requirements

- Ubuntu/Debian (or similar) VPS
- Node.js **18+**
- nginx + certbot (recommended for HTTPS)
- DNS: `api.yourdomain.com` → VPS public IP

## 1. Install Node (example)

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v   # >= 18
```

## 2. App user and clone

```bash
sudo useradd -r -m -d /opt/quittance -s /bin/bash quittance || true
sudo mkdir -p /opt/quittance
sudo chown quittance:quittance /opt/quittance

sudo -u quittance -H bash -lc '
  cd /opt/quittance
  git clone https://github.com/CemAyyildiz/Quittance.git .
  cd backend
  npm ci
  npm run build
  cp env.mvp.example .env
'
```

## 3. Configure `.env`

Edit `/opt/quittance/backend/.env`:

| Variable | Value |
|----------|--------|
| `NODE_ENV` | `production` |
| `PORT` | `3001` |
| `STELLAR_NETWORK` | `TESTNET` |
| `STELLAR_HORIZON_URL` | `https://horizon-testnet.stellar.org` |
| `FRONTEND_URL` | exact Vercel origin, no trailing slash (e.g. `https://quittance.vercel.app`) |
| `ALLOW_SIMULATE` | `false` |
| `QUITTANCE_SHUTDOWN_DEADLINE_MS` | optional, default `25000` (drain deadline on SIGTERM; the unit sets it) |
| `LOG_LEVEL` | `info` (one of `debug`, `info`, `warn`, `error`, `silent`) |
| `METRICS_TOKEN` | long random string, e.g. `openssl rand -hex 32`; leave unset to disable `/metrics` |
| `TRUST_PROXY` | what Express trusts for `req.ip`: a hop count (`1`), `loopback`, or a comma-separated CIDR list (`127.0.0.1,10.0.0.0/8`). Set `loopback`/`1` behind the bundled nginx so rate limits key on the browser address, never on the proxy or a spoofed `X-Forwarded-For` |
| `REDIS_URL` | optional `redis://` URL for the shared rate-limit store; unset keeps counters in memory and opens no Redis connection |
| `RATE_LIMIT_REDIS_FAILURE_POLICY` | what a limited route does when Redis is unreachable: `deny` (default when `NODE_ENV=production`; the route answers `503 RATE_LIMIT_UNAVAILABLE`) or `allow` (default elsewhere; the request passes unlimited). Errors are logged at most once per `RATE_LIMIT_REDIS_LOG_INTERVAL_MS` |
| `INVOICE_VERIFY_RATE_LIMIT_MAX` | optional, default `240`: verify calls allowed per invoice per window, counted apart from the per-client allowance (`SELLER_RATE_LIMIT_MAX`) |

`FRONTEND_URL` must match the browser origin of the Next.js app (CORS + payment links).

### Rate limiting and `TRUST_PROXY`

Limits are declared per route class: auth challenge/token (per client),
invoice create (per seller account and per client), invoice verify (per
client and per invoice, with independent buckets and distinct rejection
codes), anonymous reads (per client and path), and email send (per seller
account and per client). Health probes under `/api/health` never
consume a client bucket. Verify responses carry
`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` and, on `429`,
`Retry-After` (plus legacy `X-RateLimit-*` headers). Never trust a bare
`X-Forwarded-For`: set `TRUST_PROXY` to the proxy hop count or the proxy CIDR
list only, and keep nginx as the sole edge that overwrites the header.

## 4. Smoke test

```bash
sudo -u quittance -H bash -lc 'cd /opt/quittance/backend && npm start'
# elsewhere:
curl -sS http://127.0.0.1:3001/api/health/live    # process up
curl -sS http://127.0.0.1:3001/api/health/ready   # 200 once ready to serve
curl -sS http://127.0.0.1:3001/api/health/detail  # jobs, storage latency, Horizon
# Ctrl+C when OK (the server drains and exits 0), then enable systemd
```

## 5. systemd

```bash
sudo cp /opt/quittance/deploy/vps/quittance-api.service /etc/systemd/system/
# If the repo landed only under backend, copy from this folder after scp/git pull
sudo systemctl daemon-reload
sudo systemctl enable --now quittance-api
sudo systemctl status quittance-api --no-pager
```

Adjust `WorkingDirectory` / `User` in the unit if your paths differ. Restart after every `.env` change:

```bash
sudo systemctl restart quittance-api
```

**Note:** In-memory storage — process restart clears all invoices. Expected for the demo.

### Health probes and shutdown

| Route | Meaning |
|-------|---------|
| `GET /api/health` | Always `ok` (unchanged, kept for existing monitors) |
| `GET /api/health/live` | Liveness: the process answers. Never checks dependencies |
| `GET /api/health/ready` | Readiness: `503` until storage is reachable and migrated, the Stellar network config is valid and the first Horizon probe succeeded; `503` again while shutting down |
| `GET /api/health/detail` | Diagnostics: Horizon, storage latency, per-job status (`jobs[]`, `jobsStalled`) |

Point load balancers and uptime checks that decide routing at `/api/health/ready`.
A job is flagged `stalled` when it has not succeeded within 3× its interval.

On `SIGTERM`/`SIGINT` (`systemctl stop/restart`) the API stops accepting
connections, reports not ready, lets in-flight requests and the current
background-job iteration finish within `QUITTANCE_SHUTDOWN_DEADLINE_MS`
(default 25 s), closes the DB pool and exits `0` (or `1` if the deadline was
hit). The unit's `TimeoutStopSec=35` leaves headroom above that deadline; if
you raise the deadline, raise `TimeoutStopSec` too. `ExecStartPost` makes
`systemctl start` wait (up to 60 s, needs `curl`) for `/api/health/ready`, so a
start fails visibly if Horizon is unreachable or the config is invalid.

Unhandled promise rejections, uncaught exceptions and Postgres pool errors are
logged and trigger the same orderly shutdown with exit code `1`; systemd's
`Restart=always` brings the process back.

With `DATABASE_URL` set, each background job is guarded by a Postgres advisory
lock, so several API instances against one database run each job on exactly
one of them; leadership moves when that instance stops or loses its database
connection.

## 6. nginx + TLS

```bash
sudo apt-get install -y nginx certbot python3-certbot-nginx
sudo cp /opt/quittance/deploy/vps/nginx-quittance-api.conf /etc/nginx/sites-available/quittance-api
sudo sed -i 's/api.example.com/api.YOURDOMAIN.com/g' /etc/nginx/sites-available/quittance-api
sudo ln -sf /etc/nginx/sites-available/quittance-api /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d api.YOURDOMAIN.com
```

Public health check: `https://api.YOURDOMAIN.com/api/health`

## 6a. Logs and metrics

### Logs

The API writes one JSON object per line to stdout (errors to stderr), so
`journalctl -u quittance-api -o cat | jq .` works. Every request produces one
`"message":"request completed"` line with `requestId` (echoed in the
`x-request-id` response header), `method`, `route` (the route pattern such as
`/api/invoices/:id`, or `unmatched`), `status`, `durationMs`, `responseBytes`
and `aborted: true` when the client hung up first. Secrets, Stellar secret
seeds, bearer tokens, webhook signatures and email addresses are redacted
before a line is written.

### Scraping `/metrics`

`GET /metrics` serves the Prometheus text format and requires
`Authorization: Bearer $METRICS_TOKEN`. With `METRICS_TOKEN` unset it answers
404, so metrics are never public by accident. Prefer scraping over the
private network or localhost; if you scrape through nginx, keep TLS on.

```yaml
# prometheus.yml
scrape_configs:
  - job_name: quittance-api
    metrics_path: /metrics
    scheme: https
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/quittance-metrics-token   # contains METRICS_TOKEN
    static_configs:
      - targets: ['api.YOURDOMAIN.com']
```

Quick check: `curl -H "Authorization: Bearer $METRICS_TOKEN" https://api.YOURDOMAIN.com/metrics | head`

Main series (labels are bounded: route patterns, status classes, operation
names; never invoice ids, addresses or raw paths):

| Metric | Labels |
|--------|--------|
| `quittance_http_requests_total`, `quittance_http_request_duration_seconds` | `method`, `route`, `status_class` |
| `quittance_http_requests_aborted_total` | `method`, `route` |
| `quittance_verify_outcomes_total` | `endpoint` (verify, partial_payment), `code` (OK or a VerifyErrorCode) |
| `quittance_settlements_total` | `source` (verify, partial_payment, simulate, monitor, other) |
| `quittance_upstream_request_duration_seconds`, `quittance_upstream_failures_total` | `upstream` (horizon), `operation`, `outcome` |
| `quittance_monitor_pass_duration_seconds`, `quittance_monitor_last_pass_timestamp_seconds`, `quittance_monitor_settlement_lag_seconds`, `quittance_monitor_pass_failures_total`, `quittance_monitor_pending_invoices` | `monitor` |
| `quittance_webhook_deliveries_total` | `outcome` (delivered, dropped, error, disabled) |
| `quittance_email_deliveries_total` | `outcome` (sent, failed, not_configured) |
| `quittance_store_operation_duration_seconds` | `operation`, `outcome` |

Counters reset when the process restarts; use `rate()` / `increase()`.

### Sample alerts

```yaml
groups:
  - name: quittance-api
    rules:
      - alert: QuittanceApiDown
        expr: up{job="quittance-api"} == 0
        for: 2m
      - alert: QuittanceHigh5xxRate
        expr: |
          sum(rate(quittance_http_requests_total{status_class="5xx"}[5m]))
            / sum(rate(quittance_http_requests_total[5m])) > 0.05
        for: 10m
      - alert: QuittanceSlowRequests
        expr: |
          histogram_quantile(0.95, sum by (le) (rate(quittance_http_request_duration_seconds_bucket{route!="unmatched"}[5m]))) > 2
        for: 10m
      - alert: QuittanceHorizonFailing
        expr: sum(rate(quittance_upstream_failures_total{upstream="horizon"}[5m])) > 0.1
        for: 10m
      - alert: QuittancePaymentMonitorStalled
        expr: time() - max(quittance_monitor_last_pass_timestamp_seconds) > 120
        for: 5m
      - alert: QuittanceSettlementLagHigh
        expr: histogram_quantile(0.9, sum by (le) (rate(quittance_monitor_settlement_lag_seconds_bucket[15m]))) > 300
        for: 15m
      - alert: QuittanceWebhooksDropped
        expr: increase(quittance_webhook_deliveries_total{outcome=~"dropped|error"}[30m]) > 0
      - alert: QuittanceEmailFailures
        expr: increase(quittance_email_deliveries_total{outcome="failed"}[30m]) > 3
```

## 7. Wire frontend (Vercel)

Owner deploys Vercel — see [`../vercel.md`](../vercel.md). Then:

1. Set `NEXT_PUBLIC_API_URL=https://api.YOURDOMAIN.com/api`
2. Set `NEXT_PUBLIC_APP_URL` to the Vercel URL
3. Redeploy frontend
4. Ensure VPS `FRONTEND_URL` equals that Vercel origin (no trailing slash)
5. `sudo systemctl restart quittance-api`
6. Follow [`../wire-cors.md`](../wire-cors.md) until browser API calls succeed

## Files in this folder

- `quittance-api.service` — systemd unit
- `nginx-quittance-api.conf` — reverse proxy template

## Container image (optional)

`backend/Dockerfile` builds the same compiled server as an image (multi-stage, Node base pinned by digest, runs as the unprivileged `node` user, `tini` as PID 1, `HEALTHCHECK` on `/api/health`). It needs no database. Run it with a read-only root filesystem:

```bash
docker build -t quittance-api backend
docker run -d --read-only --tmpfs /tmp --env-file backend/.env -p 3001:3001 quittance-api
```

CI (`.github/workflows/backend-image.yml`) builds amd64 and arm64, scans the image (fails on HIGH/CRITICAL with a fix), publishes an SBOM artifact and smoke-tests the container read-only. To update the pinned base image see the comment at the top of the Dockerfile.

## systemd sandbox

`quittance-api.service` runs the process with `NoNewPrivileges`, a private `/tmp`, a read-only view of the filesystem (`ProtectSystem=strict`, `ReadOnlyPaths=/opt/quittance`), no capabilities and a syscall filter. Check the result on the server with `systemd-analyze security quittance-api`. Do not point `WorkingDirectory` somewhere the service must write to.
