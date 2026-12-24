#!/usr/bin/env bash

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cli_version="27.0.0"
contract_toolchain="1.91.1"
contract="quittance_receipt_hash"
package="quittance-receipt-hash"
workspace="$root/contracts"
crate="$workspace/$contract"
target_dir="$workspace/target"
artifact="$target_dir/wasm32v1-none/release/$contract.wasm"

check_cli() {
  local reported
  reported="$(stellar --version | head -n 1)"
  if [[ "$reported" != "stellar $cli_version "* ]]; then
    echo "Expected Stellar CLI $cli_version, got $reported" >&2
    exit 1
  fi
}

build_contract() {
  # The receipt anchor is one member of the contracts workspace; build only
  # that package against the shared contracts/Cargo.lock. Stellar CLI refuses
  # Rust 1.91.0 (the workspace's rust-toolchain.toml pin) for contract builds,
  # so deployable artifacts use the 1.91.1 point release unless overridden.
  (cd "$workspace" && RUSTUP_TOOLCHAIN="${QUITTANCE_CONTRACT_TOOLCHAIN:-$contract_toolchain}" \
    CARGO_TARGET_DIR="$target_dir" stellar contract build --package "$package" --locked)
}

load_network() {
  network="$1"
  case "$network" in
    local|testnet|public) ;;
    *) echo "Network must be local, testnet, or public" >&2; exit 2 ;;
  esac
  rpc_url="${STELLAR_RPC_URL:-$(jq -er --arg network "$network" '.[$network].rpcUrl' "$root/scripts/contracts/config.json")}"
  passphrase="$(jq -er --arg network "$network" '.[$network].passphrase' "$root/scripts/contracts/config.json")"
  network_flags=(--rpc-url "$rpc_url" --network-passphrase "$passphrase")
  manifest="${QUITTANCE_DEPLOYMENT_MANIFEST:-$root/deployments/$network.json}"
}

assert_network() {
  local live
  live="$(curl -fsS --max-time 15 "$rpc_url" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getNetwork"}' | jq -er '.result.passphrase')"
  if [[ "$live" != "$passphrase" ]]; then
    echo "The RPC reports a different network passphrase" >&2
    exit 1
  fi
}
