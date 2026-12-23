#!/usr/bin/env python3
"""Run a deterministic, roughly balanced shard of the Cargo workspace tests."""

import argparse
import heapq
import json
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def workspace_packages():
    result = subprocess.run(
        ["cargo", "metadata", "--no-deps", "--format-version", "1"],
        cwd=ROOT,
        check=True,
        stdout=subprocess.PIPE,
        text=True,
    )
    metadata = json.loads(result.stdout)
    members = set(metadata["workspace_members"])
    return [
        package
        for package in metadata["packages"]
        if package["id"] in members
    ]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--shard", type=int, required=True)
    parser.add_argument("--shards", type=int, required=True)
    args = parser.parse_args()
    if args.shards < 1 or not 0 <= args.shard < args.shards:
        parser.error("--shard must be between zero and --shards - 1")

    packages = workspace_packages()
    if not packages:
        raise ValueError("Cargo metadata returned no workspace members")

    # Greedy assignment by test-target count keeps large integration-test
    # crates from clustering in the same shard.
    heap = [(0, shard) for shard in range(args.shards)]
    heapq.heapify(heap)
    assignments = [[] for _ in range(args.shards)]
    weighted_packages = []
    for package in packages:
        weight = max(1, sum(bool(target["test"]) for target in package["targets"]))
        weighted_packages.append((weight, package["name"]))
    for weight, name in sorted(weighted_packages, key=lambda item: (-item[0], item[1])):
        load, shard = heapq.heappop(heap)
        assignments[shard].append(name)
        heapq.heappush(heap, (load + weight, shard))

    selected = sorted(assignments[args.shard])
    if not selected:
        raise ValueError(f"workspace produced an empty test shard {args.shard}")

    print(f"Shard {args.shard + 1}/{args.shards}: {', '.join(selected)}")
    command = ["cargo", "test"]
    for package in selected:
        command.extend(["--package", package])
    subprocess.run(command, cwd=ROOT, check=True)


if __name__ == "__main__":
    main()
