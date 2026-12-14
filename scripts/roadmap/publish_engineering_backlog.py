#!/usr/bin/env python3
"""Publish the canonical engineering backlog to GitHub.

Uses the repository's existing label taxonomy rather than inventing a parallel
scheme. Backlog labels are mapped to real remote labels; the mapping is recorded
in the publication ledger. Milestones are created only when absent.

Usage:
  python3 scripts/roadmap/publish_engineering_backlog.py --dry-run
  python3 scripts/roadmap/publish_engineering_backlog.py --yes
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BACKLOG = ROOT / "docs" / "roadmap" / "engineering-backlog.json"
LEDGER = ROOT / "docs" / "roadmap" / "publication-ledger.json"
REPO = "SorobanCrashLab/soroban-crashlab"

# Map proposed backlog labels onto labels that actually exist in the repository.
LABEL_MAP = {
    "type: feature": "type:feature",
    "type: bug": "type:bug",
    "type: security": "type:security",
    "type: documentation": "type:docs",
    "type: test": "type:test",
    "type: research": "type:task",
    "type: chore": "type:chore",
    "priority:p0": "priority:p0",
    "priority:p1": "priority:p1",
    "priority:p2": "priority:p2",
    "size: small": "complexity:trivial",
    "size: medium": "complexity:medium",
    "size: large": "complexity:high",
    "good first issue": "good first issue",
    "help wanted": "help wanted",
    "area:cli": "area:scripts",
    "component:engine": "area:fuzzer",
    "component:wasm": "area:soroban",
    "component:soroban": "area:soroban",
    "component:mutation": "area:generator",
    "component:reporting": "area:integration",
    "component:api": "area:backend",
    "component:frontend": "area:frontend",
    "component:ci": "area:ci",
    "component:security": "area:security",
    "component:testing": "area:testing",
    "component:research": "area:fuzzer",
    "area:docs": "area:docs",
    "area:ops": "area:ops",
    "area:cli": "area:scripts",
}

MILESTONE_PREFIX = "M"


def gh(*args: str, input_data: bytes | None = None) -> str:
    env = os.environ.copy()
    env.pop("GH_TOKEN", None)
    env.pop("GITHUB_TOKEN", None)
    proc = subprocess.run(
        ["gh", *args],
        cwd=ROOT,
        env=env,
        input=input_data,
        capture_output=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"gh {' '.join(args)} failed ({proc.returncode}): "
            f"{proc.stderr.decode(errors='replace')[:400]}"
        )
    return proc.stdout.decode()


def already_published() -> dict[str, int]:
    """Find stable IDs already on GitHub by scanning recent issue bodies."""
    since = (datetime.now(timezone.utc) - timedelta(days=3)).isoformat().replace("+00:00", "Z")
    raw = gh(
        "api", f"repos/{REPO}/issues?state=all&per_page=100&since={since}",
        "--paginate", "--jq", ".[] | [.number, (.body // \"\")] | @tsv",
    )
    found = {}
    for line in raw.splitlines():
        if "\t" not in line:
            continue
        num, body = line.split("\t", 1)
        match = re.search(r"Stable ID: `ENG-(\d+)`", body)
        if match:
            found[f"ENG-{match.group(1)}"] = int(num)
    return found


def remote_state():
    labels = set(
        gh("api", f"repos/{REPO}/labels", "--paginate", "--jq", ".[].name").splitlines()
    )
    milestones_raw = gh(
        "api", f"repos/{REPO}/milestones", "--paginate", "--jq", ".[] | [.number,.title] | @tsv"
    )
    milestones = {}
    for line in milestones_raw.splitlines():
        num, title = line.split("\t", 1)
        milestones[title] = int(num)
    return labels, milestones


def mapped_labels(issue):
    out = []
    for label in issue["proposed_labels"]:
        mapped = LABEL_MAP.get(label)
        if mapped and mapped not in out:
            out.append(mapped)
    return out


def body_for(issue):
    lines = [
        f"Stable ID: `{issue['id']}`",
        "",
        f"Related audit findings: {', '.join(issue['audit_findings']) or 'none'}",
        "",
        "## Description",
        "",
        issue["description"],
        "",
        "## Context",
        "",
        issue["context"],
        "",
        "## Scope",
        "",
        issue["scope"],
        "",
        "## Expected implementation",
        "",
        issue["expected_implementation"],
        "",
        "## Files likely to change",
        "",
    ]
    lines += [f"- `{f}`" for f in issue["files_likely_to_change"]]
    lines += ["", "## Acceptance criteria", ""]
    lines += [f"- [ ] {a}" for a in issue["acceptance_criteria"]]
    lines += [
        "",
        "## Testing requirements",
        "",
        issue["testing_requirements"],
        "",
        "## Dependencies",
        "",
        ", ".join(issue["dependencies"]) or "None",
        "",
        "## PR instructions",
        "",
        issue["pr_instructions"],
    ]
    return "\n".join(lines) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--yes", action="store_true")
    args = ap.parse_args()
    if not args.dry_run and not args.yes:
        ap.error("pass --dry-run or --yes")

    data = json.loads(BACKLOG.read_text())
    issues = data["issues"]
    labels, milestones = remote_state()
    missing = sorted({
        mapped for i in issues for mapped in mapped_labels(i) if mapped not in labels
    })
    print(f"remote labels: {len(labels)}; proposed labels not present locally-mapped: {missing}")

    published = already_published()
    print(f"already published on GitHub: {len(published)}")
    if published and not args.dry_run:
        existing = json.loads(LEDGER.read_text()) if LEDGER.exists() else {"published": []}
        known = {p["id"] for p in existing["published"]}
        for iid, num in published.items():
            if iid not in known:
                existing["published"].append({
                    "id": iid, "number": num,
                    "url": f"https://github.com/{REPO}/issues/{num}",
                })
        LEDGER.write_text(json.dumps(existing, indent=2) + "\n")
    created = []
    for idx, item in enumerate(issues, 1):
        if item["id"] in published and not args.dry_run:
            print(f"SKIP {item['id']} (already #{published[item['id']]})")
            continue
        title = f"[{item['category']}/{item['component']}] {item['title']}"
        milestone_name = f"{MILESTONE_PREFIX}{idx // 10 + 1}-{item['milestone_name']}"
        # Keep one milestone per roadmap pillar, not per issue.
        pillar = item["milestone_name"]
        milestone_title = f"{MILESTONE_PREFIX}-{pillar}"
        if args.dry_run:
            print(f"DRY {item['id']}: {title} | {','.join(mapped_labels(item))} | {milestone_title}")
            continue
        if milestone_title not in milestones:
            out = gh(
                "api", f"repos/{REPO}/milestones", "-f", f"title={milestone_title}",
                "-f", "state=open", "-f", "description=Canonical engineering backlog pillar",
            )
            milestones[milestone_title] = int(json.loads(out)["number"])
        cmd = [
            "api", f"repos/{REPO}/issues", "-f", f"title={title}",
            "-F", "body=@-", "-f", f"milestone={milestones[milestone_title]}",
        ]
        for label in mapped_labels(item):
            cmd += ["-f", "labels[]=" + label]
        out = gh(*cmd, input_data=body_for(item).encode())
        number = json.loads(out)["number"]
        record = {"id": item["id"], "number": number, "url": json.loads(out)["html_url"]}
        created.append(record)
        # Persist after every issue so a transient API failure never duplicates work.
        existing = json.loads(LEDGER.read_text()) if LEDGER.exists() else {"published": []}
        if not any(p["id"] == record["id"] for p in existing["published"]):
            existing["published"].append(record)
            LEDGER.write_text(json.dumps(existing, indent=2) + "\n")
        print(f"{item['id']} -> #{number}")

    if not args.dry_run:
        existing = json.loads(LEDGER.read_text()) if LEDGER.exists() else {"published": []}
        existing["published"] += created
        LEDGER.write_text(json.dumps(existing, indent=2) + "\n")
        print(f"published {len(created)} issues; ledger at {LEDGER}")


if __name__ == "__main__":
    main()
