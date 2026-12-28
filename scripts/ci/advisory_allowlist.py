"""Shared reader for security-advisory-allowlist.txt.

Each entry is `advisory-id,expiry YYYY-MM-DD,justification`. An entry without a
justification, or one past its expiry date, fails the check that reads it.
"""
import datetime
import sys
from pathlib import Path

ALLOWLIST = Path(__file__).resolve().parents[2] / "security-advisory-allowlist.txt"


def load_allowlist(path=ALLOWLIST, today=None):
    today = today or datetime.date.today()
    allow = {}
    problems = []
    for number, raw in enumerate(Path(path).read_text().splitlines(), 1):
        raw = raw.strip()
        if not raw or raw.startswith("#"):
            continue
        parts = [item.strip() for item in raw.split(",", 2)]
        if len(parts) != 3 or not parts[0] or not parts[2]:
            problems.append(f"line {number}: expected advisory-id,expiry,justification")
            continue
        advisory, expiry_text, _reason = parts
        try:
            expiry = datetime.date.fromisoformat(expiry_text)
        except ValueError:
            problems.append(f"line {number}: invalid expiry date for {advisory}")
            continue
        if expiry < today:
            problems.append(f"expired advisory allowlist entry: {advisory} ({expiry_text})")
            continue
        allow[advisory] = expiry
    if problems:
        for problem in problems:
            print(f"security-advisory-allowlist.txt: {problem}")
        sys.exit(1)
    return allow
