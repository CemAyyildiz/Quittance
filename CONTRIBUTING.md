# ontributing to Quittance

Thanks for your interest in contributing Quittance helps freelancers create invoices, accept payments on Stellar, and generate payment proof.

## Repository

- **README.md** — overview, quick start, and deployment guide
- **PLAN.md** — product model, scope, DoD, phases, and commit order (canonical plan)
- **ROADMAP.md** — short execution checklist (must not diverge from PLAN.md)
- **EVIDENCE.md** — demo URL and testnet proof for reviewers

Read **`PLAN.md`** first. It defines what is in scope for v0.1 and what is not. Do not invent alternate product paths.

---

## Stellar Wave checklist

All contributors must follow these rules before opening a pull request.

### Language

- [ ] All content is **English-only**: documentation, UI strings, comments, commit messages, and code identifiers
- [ ] No Turkish in tracked files

### Scope

- [ ] Change is within **v0.1 scope** defined in [`PLAN.md`](./PLAN.md) §7
- [ ] Identity is **Freighter wallet only** — no Google login gate for create or pay flows
- [ ] Does not introduce features listed as **Out (v0.1)** — no SMTP/Gmail API, no Postgres/Redis, no escrow, no mainnet requirement
- [ ] Does not create overlapping how-to guides; link official Freighter docs when needed

### Ownership

- [ ] One issue per contributor — no shared file ownership within a single PR
- [ ] Each Wave issue owns a single file; do not bundle multiple issues into one PR
- [ ] Additive or new-file changes preferred over editing existing files

### Hot-file conflict rule

Edit only the file named in the issue. Do not change any other file.

### Commit discipline

- [ ] One commit = one [`PLAN.md`](./PLAN.md) row
- [ ] Commit messages follow **conventional commits**: `feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`
- [ ] Local smoke test passes after each commit

### Pull request

- [ ] PR targets the **default branch** of `CemAyyildiz/Quittance`
- [ ] PR body starts with `Closes #<issue-number>` on the first line
- [ ] PR includes a **Summary** section (2–4 bullets) and a **Testing** section
- [ ] No Co-Authored-By or AI-generated attribution trailers

---

## Development workflow

### Setup

```bash
# Backend (in-memory MVP — no Postgres/Redis required)
cd backend
npm install
cp env.mvp.example .env
npm run dev:mvp     # http://localhost:3001

# Frontend
cd frontend
npm install
cp .env.example .env.local
npm run dev         # http://localhost:3000
```

### Before committing

1. Run a local smoke test: create an invoice, check the API health endpoint
2. Run `npx tsc --noEmit` in the affected workspace if you changed TypeScript files
3. Ensure your author identity matches your GitHub account

### Frontend checks before opening a pull request

```bash
cd frontend
npm ci
npm test
npm run lint
npm run build
npm run test:e2e
```

These match the jobs in `.github/workflows/frontend-typecheck.yml`.

### Code style

- TypeScript with strict mode
- Tailwind for styling (no CSS modules or styled-components)
- Prettier formatting — run `npm run format` in `frontend/` if applicable
- Follow existing patterns in the codebase; match surrounding code conventions

---

## Questions?

Open a discussion or check the existing issues before starting work.

## CI and branch protection

The required repository check is **`ci-ok`** from `.github/workflows/ci.yml`.
Workflow syntax and supply-chain policy are checked separately by
**Workflow lint**. Branch protection should require `ci-ok` (and may require
Workflow lint), rather than individual path-filtered jobs.

Pull requests from forks use `pull_request` workflows and do not require
secrets. Maintainers should approve pending workflow runs only after reviewing
the diff; re-running an approval is needed if the workflow or token permissions
change.

The Vercel preview check/deployment is not a required repository check. Fork
pull requests may not have Vercel project authorization or secrets, so preview
deployment is expected to skip or report neutral in that case; the limitation
is documented here rather than treating it as a code failure.

For the full product context, see:
- [`README.md`](./README.md) — setup, deploy, and project layout
- [`PLAN.md`](./PLAN.md) — product model, scope, and release phases
- [`ROADMAP.md`](./ROADMAP.md) — commit execution order
