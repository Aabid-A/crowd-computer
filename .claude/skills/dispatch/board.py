#!/usr/bin/env python3
"""Read the issue board and propose a batch of issues that can run in parallel.

Usage:
  python3 board.py [--batch N] [--repo owner/name]      # reads open issues via gh
  python3 board.py --from-file issues.json [--batch N]  # same JSON, for tests or MCP

Reads issue bodies in two formats: issue forms ("### Type", "### Files",
"### Blocked by" sections) and the older "- Type:" / "- Files:" lines.
Blockers come from GitHub's native blocked-by links (`native_blocked_by` in the
JSON; fetched live via gh) and from "Blocked by #n" text. Both count.

Rules:
  - candidates: open, labelled `ready` (or `blocked` whose blockers have all
    closed), not `spec`, `in-progress`, `needs-review`, `needs-human` or `parked`,
    unassigned
  - not ready: no acceptance-criteria checklist item ("- [ ] ...") in the body
  - an issue is blocked while any blocker is still open
  - ranked by how many open issues it unblocks (directly or further down), then oldest first
  - a batch never contains two issues whose files overlap (an issue with no
    files is treated as overlapping everything, so it runs alone)
Prints a plan as JSON. Changes nothing.
"""
import argparse
import json
import re
import subprocess
import sys

BLOCK_RE = re.compile(r"blocked by[:\s]*((?:#\d+[\s,and]*)+)", re.I)
NUM_RE = re.compile(r"#(\d+)")
FILES_RE = re.compile(r"^[ \t]*[-*]?[ \t]*Files:[ \t]*(.*)$", re.I | re.M)
TYPE_RE = re.compile(r"^[ \t]*[-*]?[ \t]*Type:[ \t]*([a-z-]+)", re.I | re.M)
SECTION_RE = re.compile(r"^###[ \t]+(.+?)[ \t]*$", re.M)
CHECK_RE = re.compile(r"^[ \t]*[-*][ \t]+\[[ xX]\][ \t]+\S", re.M)
SKIP_LABELS = {"spec", "in-progress", "needs-review", "needs-human", "parked"}
TYPES = {"feature", "ui", "bug", "refactor", "docs"}


def gh(*args):
    out = subprocess.run(["gh", *args], capture_output=True, text=True)
    if out.returncode != 0:
        raise RuntimeError(out.stderr.strip()[:300])
    return out.stdout


def load_live(repo):
    if not repo:
        repo = gh("repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner").strip()
    jq = (".[] | select(.pull_request | not) | {number, title, body, createdAt: .created_at,"
          " labels: [.labels[] | {name}], assignees: [.assignees[] | {login}],"
          " deps: .issue_dependencies_summary}")
    issues = [json.loads(l) for l in gh("api", "--paginate", f"repos/{repo}/issues?state=open&per_page=100", "--jq", jq).splitlines() if l.strip()]
    native = "available"
    for i in issues:
        if (i.get("deps") or {}).get("total_blocked_by", 0) > 0:
            try:
                nums = gh("api", f"repos/{repo}/issues/{i['number']}/dependencies/blocked_by",
                          "--jq", '.[] | select(.state == "open") | .number').split()
                i["native_blocked_by"] = [int(n) for n in nums]
            except RuntimeError:
                native = "unavailable"
    return issues, native


def clean(body):
    return re.sub(r"<!--.*?-->", "", body or "", flags=re.S)


def sections(body):
    parts = SECTION_RE.split(clean(body))
    out = {}
    for k, v in zip(parts[1::2], parts[2::2]):
        v = v.strip()
        out[k.strip().lower()] = "" if v in ("_No response_", "None", "none") else v
    return out


def labels(issue):
    return {(l["name"] if isinstance(l, dict) else l).lower() for l in issue.get("labels", [])}


def blockers(issue):
    body = clean(issue.get("body"))
    nums = {int(n) for n in issue.get("native_blocked_by", [])}
    for m in BLOCK_RE.finditer(body):
        nums.update(int(n) for n in NUM_RE.findall(m.group(1)))
    nums.update(int(n) for n in NUM_RE.findall(sections(body).get("blocked by", "")))
    return nums


def files(issue):
    sec = sections(issue.get("body"))
    if "files" in sec:
        raw = sec["files"]
    else:
        m = FILES_RE.search(clean(issue.get("body")))
        raw = m.group(1) if m else ""
    raw = re.sub(r"[`<>]", "", raw)
    return {p.strip().rstrip("/") for p in re.split(r"[,\s]+", raw) if p.strip() and p.strip().lower() not in ("-", "none", "unknown")}


def kind(issue):
    sec = sections(issue.get("body"))
    t = sec.get("type", "").split()[:1]
    if t and t[0].lower() in TYPES:
        return t[0].lower()
    m = TYPE_RE.search(clean(issue.get("body")))
    if m:
        return m.group(1).lower()
    return "bug" if "bug" in labels(issue) else "unknown"


def overlaps(a, b):
    if not a or not b:
        return True
    for x in a:
        for y in b:
            if x == y or x.startswith(y + "/") or y.startswith(x + "/"):
                return True
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--from-file")
    ap.add_argument("--repo")
    ap.add_argument("--batch", type=int, default=3)
    args = ap.parse_args()

    if args.from_file:
        with open(args.from_file) as f:
            issues, native = json.load(f), "from file"
    else:
        try:
            issues, native = load_live(args.repo)
        except RuntimeError as e:
            sys.exit(f"gh failed: {e}")

    open_nums = {i["number"] for i in issues}
    by_num = {i["number"]: i for i in issues}
    blocks = {i["number"]: blockers(i) for i in issues}

    unblocks = {n: set() for n in open_nums}
    for n, bs in blocks.items():
        for b in bs:
            if b in unblocks:
                unblocks[b].add(n)

    def reach(n, seen=None):
        seen = seen if seen is not None else set()
        for m in unblocks.get(n, ()):
            if m not in seen:
                seen.add(m)
                reach(m, seen)
        return seen

    candidates, waiting, not_ready = [], [], []
    for i in issues:
        ls = labels(i)
        if not ls & {"ready", "blocked"} or ls & SKIP_LABELS or i.get("assignees"):
            continue
        open_blockers = sorted(b for b in blocks[i["number"]] if b in open_nums)
        info = {
            "number": i["number"],
            "title": i["title"],
            "type": kind(i),
            "files": sorted(files(i)),
            "unblocks": len(reach(i["number"])),
        }
        if "human-verified" in ls:
            info["human_verified"] = True
        if "blocked" in ls and not open_blockers:
            info["note"] = "labelled blocked but its blockers are closed: relabel to ready"
        if open_blockers:
            info["blocked_by"] = open_blockers
            waiting.append(info)
        elif not CHECK_RE.search(clean(i.get("body"))):
            info["not_ready_because"] = "no acceptance-criteria checklist"
            not_ready.append(info)
        else:
            candidates.append(info)

    candidates.sort(key=lambda c: (-c["unblocks"], by_num[c["number"]].get("createdAt", ""), c["number"]))

    batch, held = [], []
    for c in candidates:
        clash = [b["number"] for b in batch if overlaps(set(c["files"]), set(b["files"]))]
        if len(batch) < args.batch and not clash:
            batch.append(c)
        else:
            c["held_because"] = f"overlaps #{clash[0]}" if clash else "batch full"
            held.append(c)

    print(json.dumps({"batch": batch, "held": held, "blocked": waiting, "not_ready": not_ready,
                      "in_progress": [i["number"] for i in issues if "in-progress" in labels(i)],
                      "native_links": native}, indent=2))


if __name__ == "__main__":
    main()
