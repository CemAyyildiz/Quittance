#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
check_cli
build_contract
printf '%s  %s\n' "$(stellar contract info hash --wasm "$artifact")" "$artifact"
