#!/usr/bin/env python3
"""Publish the hard-only backlog to GitHub. Resumable and idempotent."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BACKLOG = ROOT / "docs/roadmap/hard-engineering-backlog.json"
LEDGER = ROOT / "docs/roadmap/hard-publication-ledger.json"
REPO = "SorobanCrashLab/soroban-crashlab"

LABELS = ["type:task", "type:test", "priority:p1", "complexity:high",
          "area:frontend", "area:backend", "area:testing"]


def gh(*args, input_data=None):
    env = os.environ.copy(); env.pop("GH_TOKEN", None); env.pop("GITHUB_TOKEN", None)
    p = subprocess.run(["gh", *args], cwd=ROOT, env=env, input=input_data, capture_output=True)
    if p.returncode:
        raise RuntimeError(f"gh {' '.join(args)}: {p.stderr.decode()[:300]}")
    return p.stdout.decode()


def published_ids():
    since = "2026-12-14T00:00:00Z"
    raw = gh("api", f"repos/{REPO}/issues?state=all&per_page=100&since={since}",
             "--paginate", "--jq", '.[] | [.number, (.body // "")] | @tsv')
    out = {}
    for line in raw.splitlines():
        if "\t" not in line:
            continue
        num, body = line.split("\t", 1)
        m = re.search(r"Stable ID: `(HRD-\d+)`", body)
        if m:
            out[m.group(1)] = int(num)
    return out


def body_for(i):
    return "\n".join([
        f"Stable ID: `{i['id']}`",
        "",
        f"Category: {i['category']} · Complexity: **hard** · Priority: {i['priority']}",
        "",
        "## Description", "", i["description"], "",
        "## Context", "", i["context"], "",
        "## Scope", "", i["scope"], "",
        "## Expected implementation", "", i["expected_implementation"], "",
        "## Files likely to change", "",
        *[f"- `{f}`" for f in i["files_likely_to_change"]],
        "", "## Acceptance criteria", "",
        *[f"- [ ] {a}" for a in i["acceptance_criteria"]],
        "", "## Testing requirements", "", i["testing_requirements"], "",
        "## PR instructions", "", i["pr_instructions"], "",
    ]) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--yes", action="store_true")
    args = ap.parse_args()
    if not args.dry_run and not args.yes:
        ap.error("pass --dry-run or --yes")

    data = json.loads(BACKLOG.read_text())
    issues = data["issues"]
    remote_labels = set(gh("api", f"repos/{REPO}/labels", "--paginate", "--jq", ".[].name").splitlines())
    missing = [l for l in LABELS if l not in remote_labels]
    if missing:
        print("missing labels:", missing)
        return 1
    milestones_raw = gh("api", f"repos/{REPO}/milestones", "--paginate",
                        "--jq", '.[] | [.number,.title] | @tsv')
    milestones = {}
    for line in milestones_raw.splitlines():
        n, t = line.split("\t", 1); milestones[t] = int(n)
    existing = published_ids()
    print(f"already published: {len(existing)}")
    created = []
    for i in issues:
        if i["id"] in existing and not args.dry_run:
            continue
        title = i["title"]
        if args.dry_run:
            print(f"DRY {i['id']}: {title} | {i['milestone']}")
            continue
        mtitle = "M-" + i["milestone"]
        if mtitle not in milestones:
            out = gh("api", f"repos/{REPO}/milestones", "-f", f"title={mtitle}",
                     "-f", "state=open", "-f", "description=Hard-only engineering backlog")
            milestones[mtitle] = int(json.loads(out)["number"])
        cmd = ["api", f"repos/{REPO}/issues", "-f", f"title={title}", "-F", "body=@-",
               "-f", f"milestone={milestones[mtitle]}"]
        for l in i["proposed_labels"]:
            cmd += ["-f", "labels[]=" + l]
        out = gh(*cmd, input_data=body_for(i).encode())
        obj = json.loads(out)
        rec = {"id": i["id"], "number": obj["number"], "url": obj["html_url"]}
        created.append(rec)
        existing[i["id"]] = obj["number"]
        ledger = json.loads(LEDGER.read_text()) if LEDGER.exists() else {"published": []}
        if not any(p["id"] == rec["id"] for p in ledger["published"]):
            ledger["published"].append(rec)
            LEDGER.write_text(json.dumps(ledger, indent=2) + "\n")
        print(f"{i['id']} -> #{obj['number']}")
    if created:
        ledger = json.loads(LEDGER.read_text())
        seen = {}
        for p in ledger["published"]:
            seen[p["id"]] = p
        ledger["published"] = sorted(seen.values(), key=lambda x: int(x["id"].split("-")[1]))
        ledger["count"] = len(ledger["published"])
        LEDGER.write_text(json.dumps(ledger, indent=2) + "\n")
    print(f"published {len(created)} new issues; total tracked {len(existing)}")


if __name__ == "__main__":
    main()
