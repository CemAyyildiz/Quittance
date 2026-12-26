#!/usr/bin/env python3
"""Fails on any high or critical production advisory that is not allowlisted."""
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from advisory_allowlist import load_allowlist  # noqa: E402

allow = load_allowlist()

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
    findings = audit["vulnerabilities"]
    for name, finding in findings.items():
        if finding.get("severity") not in ("high", "critical"):
            continue
        advisories = []
        sourced = False
        for via in finding.get("via", []):
            if isinstance(via, dict):
                # Each advisory carries its own severity; a moderate advisory
                # on a package that also has a high one needs no entry.
                if via.get("severity") in ("high", "critical"):
                    advisories.append(via.get("url", "").rsplit("/", 1)[-1] or name)
            elif via in findings:
                # Inherited from a dependency that is reported, and checked,
                # under its own name.
                sourced = True
        if not advisories and not sourced:
            advisories = [name]
        missing = [advisory for advisory in advisories if advisory not in allow]
        if missing:
            print(f"{directory}: unaccepted high/critical finding in {name}: {', '.join(missing)}")
            failed = True
raise SystemExit(1 if failed else 0)
