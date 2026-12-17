# Visual Snapshot Review & Approval UI - #2298

- Branch: `issue/077-frontend-visual-snapshot-review`
- Status: Phase 1 scaffold - artifact ingestion/index + queue/dashboard.
- Closes #2298 (phases 2-4 as listed in the issue.)

Scope (from the issue): CI artifact ingestion and indexed browser for snapshot
runs, suites and changed files; side-by-side, overlay, slider and pixel-diff
diff viewers; annotation and classification (bug/intended/flaky); baseline
update workflow with approvals, guardrails, audit trail, CI/PR links and
permission-aware operations; scalable performance, a11y, tests and docs.

## Approval binding (#2568)

- Snapshot changes are indexed with a stable `baselineKey` and a deterministic
  `artifactHash` derived from baseline identity, before/after/diff artifacts,
  and diff config.
- Baseline proposals and approvals are versioned per baseline key and store the
  `artifactHash` they apply to.
- A new artifact for the same baseline supersedes pending proposals for the old
  hash and requires a fresh approval.
- Approval history is preserved, but an old approval cannot resolve as approved
  for a replacement artifact.
