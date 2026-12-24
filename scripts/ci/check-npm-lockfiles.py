#!/usr/bin/env python3
import json
from pathlib import Path

failed = False
for lock in (Path("backend/package-lock.json"), Path("frontend/package-lock.json")):
    data = json.loads(lock.read_text())
    for package, details in data.get("packages", {}).items():
        resolved = details.get("resolved")
        if not resolved:
            continue
        if "registry.npmjs.org" not in resolved:
            print(f"{lock}: non-public registry for {package or '<root>'}: {resolved}")
            failed = True
        if not details.get("integrity"):
            print(f"{lock}: missing integrity for {package or '<root>'}")
            failed = True
raise SystemExit(1 if failed else 0)
