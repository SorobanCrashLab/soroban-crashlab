# ADR 0018: Integration branch policy

**Status:** Accepted (amended 2026-12-14: branch is now the repository default)
**Date:** 2026-12-14

## Context

`CONTRIBUTING.md` told contributors to branch from `main`. All 140 generated
issues in `scripts/roadmap/issues.json` said to target `main`. The PR template
said nothing about a target branch. During the transformation, work must not
land on `main` before the owner approves it.

## Problem

Conflicting instructions would send contributors to different bases and make
review and promotion unpredictable.

## Options considered

1. Work directly on `main` and rely on review after the fact.
2. Use a long-lived development branch as the integration base.
3. Use per-contributor forks with no shared integration branch.

## Decision

Option 2. `main` remains untouched. `rebuild/product-foundation` is the
repository default branch and the integration branch; GitHub uses it as the
base for new PRs. Contributors branch from it and target it. `main` is updated
only after explicit owner approval; no automatic merge or force-push.

## Consequences

- **Positive:** Protects `main`, gives reviewers one stable base, and allows
  breaking work to be reviewed as a coherent unit.
- **Negative:** Contributors must remember to retarget PRs away from `main`.
- **Mitigations:** Update CONTRIBUTING.md, the PR template, issue bodies and the
  backlog generator together; add a checklist item to the PR template.

## Alternatives rejected

Option 1 violates the owner's non-negotiable constraint. Option 3 loses a single
integration point and complicates coordinated CI.

## Verification

`git rev-parse main origin/main` remained at `2d724ff5` after all work on this
branch. Grep for "targeting `main`" in contributor docs must be empty once the
generated issue bodies are regenerated (tracked as a backlog item).
