#!/usr/bin/env python3
"""Set GitHub's native issue relations. Safe to run again: existing links are skipped.

  relate.py --repo owner/name sub <parent> <child> [<child> ...]   # children become sub-issues
  relate.py --repo owner/name blocked <issue> <blocker> [...]      # issue is blocked by blockers
  add --dry-run to print the calls without making them

Issue numbers are given as plain numbers (12, not #12). Needs `gh` logged in.
Prints one line per link and exits non-zero if any link failed.
"""
import argparse
import json
import subprocess
import sys


def gh(*args):
    out = subprocess.run(["gh", *args], capture_output=True, text=True)
    if out.returncode != 0:
        raise RuntimeError((out.stderr or out.stdout).strip()[:300])
    return out.stdout


def issue_id(repo, n):
    return int(gh("api", f"repos/{repo}/issues/{n}", "--jq", ".id").strip())


def existing(repo, n, kind):
    path = f"repos/{repo}/issues/{n}/sub_issues" if kind == "sub" else f"repos/{repo}/issues/{n}/dependencies/blocked_by"
    return {i["number"] for i in json.loads(gh("api", "--paginate", path) or "[]")}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", required=True)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("kind", choices=["sub", "blocked"])
    ap.add_argument("target", type=int)
    ap.add_argument("others", type=int, nargs="+")
    a = ap.parse_args()
    if "/" not in a.repo:
        sys.exit("--repo must be owner/name")

    failed = 0
    try:
        have = set() if a.dry_run else existing(a.repo, a.target, a.kind)
    except RuntimeError as e:
        sys.exit(f"FAIL   could not read #{a.target}'s links: {e}")

    for o in a.others:
        what = f"#{o} as sub-issue of #{a.target}" if a.kind == "sub" else f"#{a.target} blocked by #{o}"
        if o == a.target:
            print(f"FAIL   {what}: an issue can't link to itself"); failed = 1; continue
        if o in have:
            print(f"skip   {what} (already linked)"); continue
        if a.kind == "sub":
            path, field = f"repos/{a.repo}/issues/{a.target}/sub_issues", "sub_issue_id"
        else:
            path, field = f"repos/{a.repo}/issues/{a.target}/dependencies/blocked_by", "issue_id"
        if a.dry_run:
            print(f"dry-run: gh api --method POST {path} -F {field}=<id of #{o}>"); continue
        try:
            gh("api", "--method", "POST", path, "-F", f"{field}={issue_id(a.repo, o)}")
            print(f"ok     {what}")
        except RuntimeError as e:
            print(f"FAIL   {what}: {e}"); failed = 1
    sys.exit(failed)


if __name__ == "__main__":
    main()
