#!/usr/bin/env python3
"""Start the next workers without a model: read the board, fill free slots.

  python3 auto.py --repo owner/name [--max-workers 2] [--dry-run]
  python3 auto.py --from-file plan.json [--max-workers 2] --dry-run   # tests

Runs board.py, counts issues already `in-progress`, and for each free slot
labels the next batch issue `agent` and `in-progress` (removing `ready` and
`blocked`). The `agent` label starts the worker workflow. Issues that are only
labelled `blocked` but whose blockers have closed are picked up too.
Prints one line per action. Changes nothing with --dry-run.
"""
import argparse
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def run(cmd):
    out = subprocess.run(cmd, capture_output=True, text=True)
    if out.returncode != 0:
        raise RuntimeError((out.stderr or out.stdout).strip()[:300])
    return out.stdout


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo")
    ap.add_argument("--from-file", help="a board.py plan (JSON), instead of running board.py")
    ap.add_argument("--max-workers", type=int, default=2)
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    if a.from_file:
        with open(a.from_file) as f:
            plan = json.load(f)
    else:
        if not a.repo:
            sys.exit("--repo is required")
        try:
            plan = json.loads(run([sys.executable, os.path.join(HERE, "board.py"),
                                   "--repo", a.repo, "--batch", str(max(a.max_workers, 1))]))
        except (RuntimeError, ValueError) as e:
            sys.exit(f"board failed: {e}")

    busy = len(plan.get("in_progress", []))
    slots = a.max_workers - busy
    print(f"board: {len(plan.get('batch', []))} ready, {busy} in progress, {max(slots, 0)} free slot(s)")
    if slots <= 0:
        return

    failed = 0
    for issue in plan.get("batch", [])[:slots]:
        n = issue["number"]
        cmd = ["gh", "issue", "edit", str(n), "--add-label", "agent", "--add-label", "in-progress",
               "--remove-label", "ready", "--remove-label", "blocked"]
        if a.repo:
            cmd += ["--repo", a.repo]
        if a.dry_run:
            print(f"dry-run: {' '.join(cmd)}")
            continue
        try:
            run(cmd)
            print(f"started #{n} {issue.get('title', '')}")
        except RuntimeError as e:
            print(f"FAIL   #{n}: {e}")
            failed = 1
    sys.exit(failed)


if __name__ == "__main__":
    main()
