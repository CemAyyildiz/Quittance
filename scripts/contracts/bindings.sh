#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
check_cli
case "${1:-}" in
  ""|--check) ;;
  *) echo "Usage: $0 [--check]" >&2; exit 2 ;;
esac

generated="$(mktemp -d)"
trap 'find "$generated" -depth -delete' EXIT
stellar contract bindings typescript --wasm "$artifact" --output-dir "$generated/bindings"
node - "$generated/bindings/src/index.ts" > "$generated/receipt-anchor.json" <<'NODE'
const fs = require('node:fs');
const source = fs.readFileSync(process.argv[2], 'utf8');
const match = source.match(/new ContractSpec\((\[[\s\S]+?\])\)/);
if (!match) throw new Error('Generated package did not contain a contract specification');
const entries = JSON.parse(match[1]);
console.log(JSON.stringify({
  generatedBy: 'scripts/contracts/bindings.sh',
  entries,
}, null, 2));
NODE

committed="$root/contracts/bindings/receipt-anchor.json"
if [[ "${1:-}" == --check ]]; then
  diff -u "$committed" "$generated/receipt-anchor.json"
else
  cp "$generated/receipt-anchor.json" "$committed"
fi
