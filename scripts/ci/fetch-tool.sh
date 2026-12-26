#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: $0 <url> <output> <checksum-key>"
  exit 2
}

[[ $# -eq 3 ]] || usage

url="$1"
output="$2"
key="$3"
checksums="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/scripts/ci/tool-checksums.txt"

expected="$(awk -v key="$key" '$1 == key { print $2; found=1 } END { if (!found) exit 1 }' "$checksums")"
mkdir -p "$(dirname "$output")"
curl --fail --location --retry 3 --output "$output" "$url"

if command -v sha256sum >/dev/null; then
  actual="$(sha256sum "$output" | awk '{print $1}')"
else
  actual="$(shasum -a 256 "$output" | awk '{print $1}')"
fi

if [[ "$actual" != "$expected" ]]; then
  echo "Checksum mismatch for $key" >&2
  echo "expected $expected" >&2
  echo "actual   $actual" >&2
  rm -f "$output"
  exit 1
fi
