# Quittance MVP API — VPS runbook

Self-host `server-mvp.ts` (in-memory). The server is compiled: `npm run build` emits `dist/server-mvp.js` and every target below runs that same file with plain `node` (`npm start`). Do **not** use the legacy Postgres `server.ts` (`npm run start:legacy`) for the public demo.

## Deployment targets

| Target | Entrypoint | Background jobs (expiry sweep, payment monitor) |
|--------|------------|--------------------------------------------------|
| VPS + systemd (this guide) | `node dist/server-mvp.js` | Supported: the process is long-lived |
| Render web service (`backend/render.yaml`) | `npm start` | Supported on a plan that does not sleep the service |
| Vercel (`backend/vercel.json`) | `dist/server-mvp.js` as a function | **Not supported**: a serverless function cannot keep timers running, so invoices are neither expired nor matched to payments in the background, and its in-memory store does not persist between invocations. Use it only to try the read and create endpoints. |

`backend/` is self-contained: CI copies only that directory to a temporary location, runs `npm ci && npm run build`, starts `dist/server-mvp.js` and probes `/api/health`. Anything the server needs from elsewhere in the repository must be generated into `src/generated/` by `scripts/generate-runtime-files.mjs`.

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

`FRONTEND_URL` must match the browser origin of the Next.js app (CORS + payment links).

## 4. Smoke test

```bash
sudo -u quittance -H bash -lc 'cd /opt/quittance/backend && npm start'
# elsewhere:
curl -sS http://127.0.0.1:3001/api/health
# Ctrl+C when OK, then enable systemd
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
