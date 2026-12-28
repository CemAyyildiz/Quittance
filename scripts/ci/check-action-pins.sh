#!/usr/bin/env bash
set -euo pipefail

failed=0
while IFS= read -r match; do
  [[ -z "$match" ]] && continue
  ref="${match##*@}"
  if [[ ! "$ref" =~ ^[0-9a-fA-F]{40}$ ]]; then
    echo "Unpinned action: $match" >&2
    failed=1
  fi
done < <(grep -RhoE '^[[:space:]-]*uses:[[:space:]]+[^[:space:]#]+@[[:space:]A-Za-z0-9._/-]*' .github/workflows | sed 's/[[:space:]]*$//' | grep -vE 'uses:[[:space:]]+\./')

if grep -RIn 'pull_request_target' .github/workflows; then
  echo "pull_request_target is forbidden" >&2
  failed=1
fi
if grep -RInE 'permissions:[[:space:]]*(write-all|[^#]*write)' .github/workflows; then
  echo "Workflow write permissions require review" >&2
  failed=1
fi

exit "$failed"
