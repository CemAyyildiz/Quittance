# Frontend deploy handoff (Vercel)

You deploy this part in the Vercel dashboard or CLI. API stays on your VPS — see [`deploy/vps/README.md`](./vps/README.md).

## Prerequisites

- Frontend production build already verified locally (`cd frontend && npm run build`).
- Public API base known, e.g. `https://api.yourdomain.com` (must expose `GET /api/health`).

## Option A — Dashboard

1. Import https://github.com/CemAyyildiz/Quittance  
2. **Root Directory:** `frontend`  
3. Framework: Next.js (`frontend/vercel.json`)  
4. Production env vars. The build fails, naming the variable, if a required one is missing or unsafe:

| Variable | Value | Required |
|----------|--------|----------|
| `NEXT_PUBLIC_API_URL` | `https://api.YOURDOMAIN.com/api` (https, not localhost, not a quick-tunnel host) | yes |
| `NEXT_PUBLIC_APP_URL` | `https://YOUR-PROJECT.vercel.app` (update after first deploy if needed) | yes |
| `NEXT_PUBLIC_STELLAR_NETWORK` | `TESTNET` or `PUBLIC` | yes |
| `NEXT_PUBLIC_HORIZON_URL` | `https://horizon-testnet.stellar.org` | no (defaults from the network) |
| `NEXT_PUBLIC_APP_NAME` | `Quittance` | no |
| `NEXT_PUBLIC_USE_MOCK` | `false` (`true` is rejected in a deployed build) | no |
| `NEXT_PUBLIC_FEEDBACK_EMAIL` | an inbox for `/feedback` | no |
| `QUITTANCE_SERVER_API_URL` | internal API address for server-rendered link previews (not exposed to the browser) | no |

There is no fallback host. Deleting `NEXT_PUBLIC_API_URL` fails the build; it never points the site at a default.

5. Deploy → copy the production URL.

## Option B — CLI

```bash
cd frontend
vercel login
vercel link   # root = this frontend folder / monorepo rootDir frontend
vercel env add NEXT_PUBLIC_API_URL production
vercel env add NEXT_PUBLIC_STELLAR_NETWORK production   # TESTNET
vercel env add NEXT_PUBLIC_APP_URL production
vercel env add NEXT_PUBLIC_API_URL preview               # optional: a staging API
vercel --prod
```

## Preview deployments

A Vercel preview (`VERCEL_ENV=preview`) uses the **preview profile**: no variable is required, so pull requests from forks, which build without project secrets, still pass. Set `NEXT_PUBLIC_API_URL` for the Preview environment to point previews at a staging API; any http(s) URL is accepted there. When it is not set the preview has no API and says so. `NEXT_PUBLIC_APP_URL` defaults to the preview host. Every preview shows a "Preview deployment, not production" banner. Malformed values (a non-URL, an unknown network) still fail the build.

## After deploy — CORS wire-up

1. On VPS `.env`, set `FRONTEND_URL` to the **exact** Vercel origin (no trailing slash).  
2. `sudo systemctl restart quittance-api`  
3. From a browser on the Vercel site, confirm API calls succeed (Network tab).  
4. Smoke: `curl -sS https://api.YOURDOMAIN.com/api/health`  
5. Paste both URLs into [`EVIDENCE.md`](../EVIDENCE.md) and GrantFox official links.

Checklist (copy/paste): [`wire-cors.md`](./wire-cors.md).
