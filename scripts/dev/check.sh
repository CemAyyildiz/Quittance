#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
(cd backend && npm test && npx tsc --noEmit)
(cd frontend && npm test && npx tsc --noEmit -p tsconfig.json)
cargo test --manifest-path contracts/Cargo.toml --locked -p quittance-contracts-example
