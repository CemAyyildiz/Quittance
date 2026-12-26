#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
if [[ $# -lt 2 || $# -gt 3 || "$2" != "$contract" || ( $# -eq 3 && "$3" != --confirm-public ) ]]; then
  echo "Usage: $0 <local|testnet|public> quittance_receipt_hash [--confirm-public]" >&2
  exit 2
fi
load_network "$1"
if [[ "$network" == public && "${3:-}" != --confirm-public ]]; then
  echo "Public deployments require --confirm-public" >&2
  exit 2
fi
check_cli
assert_network
build_contract
hash="$(stellar contract info hash --wasm "$artifact")"
revision="$(git -C "$root" rev-parse HEAD)"
sdk="$(awk '/^name = "soroban-sdk"$/ { getline; gsub(/"/,"",$3); print $3; exit }' "$workspace/Cargo.lock")"
if [[ -n "${STELLAR_ACCOUNT:-}" ]]; then
  deployer="$(node "$root/scripts/contracts/rpc.cjs" account)"
elif [[ -n "${QUITTANCE_DEPLOYER_IDENTITY:-}" ]]; then
  deployer="$(stellar keys address "$QUITTANCE_DEPLOYER_IDENTITY")"
  export STELLAR_ACCOUNT="$QUITTANCE_DEPLOYER_IDENTITY"
else
  echo "Set STELLAR_ACCOUNT to a signing seed or QUITTANCE_DEPLOYER_IDENTITY to a CLI identity" >&2
  exit 2
fi

constructor="$(jq -ce --arg network "$network" --arg contract "$contract" '.[$network].contracts[$contract]' "$root/scripts/contracts/config.json")"
# A constructor value of "@deployer" stands for the deploying account, so the
# contract administrator defaults to whoever deploys it.
constructor="$(jq -c --arg deployer "$deployer" 'with_entries(if .value == "@deployer" then .value = $deployer else . end)' <<<"$constructor")"

lock="$manifest.lock"
mkdir "$lock"
trap 'find "$lock" -depth -delete' EXIT
working="$lock/manifest.json"
if [[ -f "$manifest" ]]; then
  cp "$manifest" "$working"
else
  jq -n --arg network "$network" '{network:$network,contracts:{}}' > "$working"
fi
jq -e --arg network "$network" '.network == $network and (.contracts | type == "object")' "$working" >/dev/null
previous="$(jq -r --arg contract "$contract" --arg hash "$hash" --argjson constructor "$constructor" '
  .contracts[$contract].current | select(.artifactHash == $hash and .constructor == $constructor) | .contractId
' "$working")"
if [[ -n "$previous" ]]; then
  installed="$(stellar contract info hash --id "$previous" "${network_flags[@]}")"
  if [[ "$installed" == "$hash" ]]; then
    printf '%s already deployed with %s\n' "$previous" "$hash"
    exit 0
  fi
  echo "The manifest entry no longer points to the expected Wasm" >&2
  exit 1
fi

salt="$(printf '%s\n' "$contract" "$hash" "$constructor" | shasum -a 256 | awk '{print $1}')"
expected_id="$(stellar contract id wasm --source-account "$deployer" --salt "$salt" "${network_flags[@]}")"
if installed="$(stellar contract info hash --id "$expected_id" "${network_flags[@]}" 2>"$lock/lookup.log")"; then
  if [[ "$installed" != "$hash" ]]; then
    echo "The deterministic deployment address already uses a different Wasm" >&2
    exit 1
  fi
  contract_id="$expected_id"
else
  uploaded="$(stellar contract upload --wasm "$artifact" --optimize=false "${network_flags[@]}")"
  [[ "$uploaded" == "$hash" ]] || { echo "Uploaded Wasm hash does not match local build" >&2; exit 1; }
  args=()
  while IFS=$'\t' read -r key value; do
    [[ "$key" =~ ^[a-z][a-z0-9_-]*$ ]] || { echo "Invalid constructor name" >&2; exit 2; }
    args+=("--$key" "$value")
  done < <(jq -r 'to_entries[] | [.key, (.value | tostring)] | @tsv' <<<"$constructor")
  if (("${#args[@]}")); then
    contract_id="$(stellar contract deploy --wasm-hash "$hash" --salt "$salt" "${network_flags[@]}" -- "${args[@]}")"
  else
    contract_id="$(stellar contract deploy --wasm-hash "$hash" --salt "$salt" "${network_flags[@]}")"
  fi
  [[ "$contract_id" == "$expected_id" ]]
fi

ledger="$(node "$root/scripts/contracts/rpc.cjs" ledger "$rpc_url" "$contract_id")"
jq --arg name "$contract" --arg id "$contract_id" --arg hash "$hash" --arg commit "$revision" \
  --arg sdk "$sdk" --arg deployer "$deployer" --argjson ledger "$ledger" --argjson constructor "$constructor" '
  .contracts[$name] as $old
  | .contracts[$name] = {
    current: {contractId:$id,artifactHash:$hash,sourceCommit:$commit,sdkVersion:$sdk,deployer:$deployer,ledger:$ledger,constructor:$constructor},
    history: (($old.history // []) + (if $old.current then [$old.current] else [] end))
  }
' "$working" > "$lock/complete.json"
mv "$lock/complete.json" "$manifest"
printf '%s deployed at ledger %s with %s\n' "$contract_id" "$ledger" "$hash"
