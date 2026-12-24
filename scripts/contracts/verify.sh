#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
if [[ $# -ne 2 || "$2" != "$contract" ]]; then
  echo "Usage: $0 <local|testnet|public> quittance_receipt_hash" >&2
  exit 2
fi
load_network "$1"
check_cli
assert_network
id="$(jq -er --arg name "$contract" '.contracts[$name].current.contractId' "$manifest")"
expected="$(jq -er --arg name "$contract" '.contracts[$name].current.artifactHash' "$manifest")"
build_contract
local_hash="$(stellar contract info hash --wasm "$artifact")"
network_hash="$(stellar contract info hash --id "$id" "${network_flags[@]}")"
if [[ "$local_hash" != "$expected" || "$network_hash" != "$expected" ]]; then
  echo "Manifest, local build and network artifact disagree" >&2
  exit 1
fi
printf 'Verified %s: %s\n' "$id" "$expected"
