#!/usr/bin/env python3
"""Runs `cargo audit` and fails on any vulnerability that is not allowlisted."""
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from advisory_allowlist import load_allowlist  # noqa: E402

allow = load_allowlist()
directory = sys.argv[1] if len(sys.argv) > 1 else "contracts"

proc = subprocess.run(["cargo", "audit", "--json"], cwd=directory, text=True, stdout=subprocess.PIPE)
# An empty or unparseable report is a failed audit, never a clean one.
try:
    report = json.loads(proc.stdout)
    found = report["vulnerabilities"]["list"]
except (TypeError, ValueError, KeyError):
    print(f"{directory}: cargo audit produced no usable report (exit {proc.returncode})")
    raise SystemExit(1)
if not isinstance(found, list):
    print(f"{directory}: cargo audit produced no usable report (exit {proc.returncode})")
    raise SystemExit(1)

failed = False
for item in found:
    advisory = (item.get("advisory") or {}).get("id") or "unknown"
    package = item.get("package") or {}
    label = f"{package.get('name', '?')} {package.get('version', '?')}"
    if advisory in allow:
        print(f"{directory}: accepted until {allow[advisory]}: {advisory} ({label})")
        continue
    print(f"{directory}: unaccepted advisory {advisory} in {label}")
    failed = True
raise SystemExit(1 if failed else 0)
