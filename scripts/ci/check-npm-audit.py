#!/usr/bin/env python3
import datetime
import json
import subprocess
import sys
from pathlib import Path

allow = {}
for raw in Path("security-advisory-allowlist.txt").read_text().splitlines():
    raw = raw.strip()
    if not raw or raw.startswith("#"):
        continue
    advisory, expiry, *_ = [item.strip() for item in raw.split(",", 2)]
    allow[advisory] = datetime.date.fromisoformat(expiry)

today = datetime.date.today()
for advisory, expiry in allow.items():
    if expiry < today:
        print(f"Expired advisory allowlist entry: {advisory}")
        sys.exit(1)

failed = False
for directory in ("backend", "frontend"):
    proc = subprocess.run(
        ["npm", "audit", "--omit=dev", "--json"],
        cwd=directory,
        text=True,
        stdout=subprocess.PIPE,
    )
    # An empty or unparseable report is a failed audit, never a clean one.
    try:
        audit = json.loads(proc.stdout)
    except (TypeError, ValueError):
        audit = None
    if not isinstance(audit, dict) or not isinstance(audit.get("vulnerabilities"), dict):
        detail = audit.get("error") if isinstance(audit, dict) else None
        print(f"{directory}: npm audit produced no usable report (exit {proc.returncode}): {detail or 'empty or invalid output'}")
        failed = True
        continue
    for name, finding in audit.get("vulnerabilities", {}).items():
        if finding.get("severity") not in ("high", "critical"):
            continue
        advisories = []
        for via in finding.get("via", []):
            if isinstance(via, dict):
                url = via.get("url", "")
                advisories.append(url.rsplit("/", 1)[-1])
        if not advisories:
            advisories = [name]
        if all(advisory in allow for advisory in advisories):
            continue
        print(f"{directory}: unaccepted high/critical finding in {name}: {', '.join(advisories)}")
        failed = True
raise SystemExit(1 if failed else 0)
