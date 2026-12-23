#!/usr/bin/env python3
"""Build each deployable contract and enforce the checked-in wasm size budget."""

import json
import os
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
TARGET = "wasm32v1-none"
ARTIFACT_DIR = ROOT / "target" / TARGET / "release"


def cargo_metadata():
    result = subprocess.run(
        ["cargo", "metadata", "--no-deps", "--format-version", "1"],
        cwd=ROOT,
        check=True,
        stdout=subprocess.PIPE,
        text=True,
    )
    return json.loads(result.stdout)


def main():
    budget = json.loads((ROOT / "wasm-size-budget.json").read_text())
    max_bytes = budget.get("max_bytes_per_contract")
    if not isinstance(max_bytes, int) or max_bytes <= 0:
        raise ValueError("max_bytes_per_contract must be a positive integer")

    metadata = cargo_metadata()
    members = set(metadata["workspace_members"])
    packages = [package for package in metadata["packages"] if package["id"] in members]
    deployables = []
    seen_artifacts = set()
    for package in packages:
        for target in package["targets"]:
            if "cdylib" not in target["kind"]:
                continue
            artifact = target["name"].replace("-", "_")
            if artifact in seen_artifacts:
                raise ValueError(f"duplicate cdylib artifact name: {artifact}")
            seen_artifacts.add(artifact)
            deployables.append((package["name"], artifact))

    if not deployables:
        raise ValueError("no cdylib workspace members found")

    packages_to_build = sorted({package for package, _ in deployables})
    command = [
        "cargo",
        "build",
        "--release",
        "--target",
        TARGET,
        "--lib",
    ]
    for package in packages_to_build:
        command.extend(["--package", package])
    subprocess.run(command, cwd=ROOT, check=True)

    results = []
    failures = []
    for package, artifact in sorted(deployables):
        candidates = [
            ARTIFACT_DIR / f"{artifact}.wasm",
            ARTIFACT_DIR / f"lib{artifact}.wasm",
        ]
        path = next((candidate for candidate in candidates if candidate.is_file()), None)
        if path is None:
            failures.append(f"{package}: wasm artifact not found (expected {candidates[0].name})")
            continue
        size = path.stat().st_size
        results.append((package, path.name, size))
        if size > max_bytes:
            failures.append(
                f"{package}: {size:,} bytes exceeds the {max_bytes:,}-byte budget"
            )

    lines = [
        f"### WebAssembly artifact sizes (maximum {max_bytes:,} bytes each)",
        "",
        "| Package | Artifact | Size | Budget result |",
        "|---|---|---:|---|",
    ]
    for package, filename, size in results:
        state = "PASS" if size <= max_bytes else "FAIL"
        lines.append(f"| `{package}` | `{filename}` | {size:,} bytes | {state} |")
    report = "\n".join(lines) + "\n"
    print(report)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as output:
            output.write(report)

    if failures:
        print("\n".join(failures), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(error, file=sys.stderr)
        raise SystemExit(1)
