# CI quality gates

This document is the authoritative list of what CI checks, what blocks a merge,
and what does not. It exists because the previous `ci.yml` was a placeholder
that always passed, which made a green badge meaningless.

Branch protection has **not** been configured by this work. The table below is
the proposed required set; a maintainer must enable it in repository settings
and verify it. Do not claim these checks are enforced until that is done.

## Required checks (proposed for branch protection)

| Workflow | Job / check | Protects |
|---|---|---|
| `rust-quality.yml` | `quality` | `cargo fmt --check`, locked workspace check, unit + integration tests, doc tests, host-runner feature compilation |
| `wasm.yml` | `wasm` | Real `stellar contract build`, artifact validation, host execution of a freshly compiled WASM contract |
| `web-gate.yml` | existing web gate | pnpm lockfile, typecheck, lint, unit tests. **Currently blocked by 171 TypeScript errors** (AUD-013) — see below |
| `regression-suite.yml` | existing fixture replay | Known reproducer corpus stays replayable |
| `docs-links.yml` | existing link/ADR check | Documentation refers to real paths |
| `action-pins.yml` | `scripts/check-action-pins.sh` | All remote actions pinned to immutable commit SHAs |

## Report-only / scheduled checks

These run and report, but must not block a merge until their known debt is
resolved:

- `rust-quality.yml` → Clippy step: warnings are printed, not denied. There are
  pre-existing warnings (dead code in feature-gated stubs, style lints). Track
  reduction as a backlog item; do not simply add broad `#[allow]` attributes.
- `coverage.yml`, `mutation.yml`, `flake-watch.yml`, `perf-harness.yml`,
  `lighthouse.yml`, `size-limit.yml`, `dependency-audit.yml`, `codeql.yml`,
  `nightly-health.yml`, `backlog-freshness.yml`.
- `e2e.yml` visual snapshot gate: enabled only when `VISUAL_ENFORCE=true`.

## Release-only checks

- `release.yml` (changelog, SBOM, signed artifacts)
- `sentry-release.yml` (source maps)
- `docker-build.yml` with image signing

## Known blockers to making `web-gate.yml` required

`pnpm exec tsc --noEmit` fails with 171 diagnostics (see
`docs/audits/initial-repository-audit.md`, AUD-013). Making the gate required
before fixing them would block every PR for reasons unrelated to the change.
Fix the errors first, then flip this check to required.

## Hardening decisions applied in this branch

- `nightly-health.yml` was stored as a base64 blob that decoded to invalid
  YAML/Python. Replaced with a valid, read-only report workflow.
- `scripts/check-action-pins.sh` previously ignored `uses: …@vN` refs while
  claiming all pins were SHAs. It now rejects mutable refs and allows a shared
  SHA only across actions in the same repository.
- All remote action references were resolved to immutable commit SHAs and
  verified to exist.
- `vercel-preview.yml` now explicitly skips fork PRs and pins the Vercel CLI.
- `e2e.yml` declares least-privilege `permissions`.
- `ci.yml` is a documented pointer, not a fake green check.

## How to add a new required check

1. Add it to a logically named workflow with `permissions: contents: read` by default.
2. Run it on `pull_request` and on the default branch (`rebuild/product-foundation`) plus `main` for release verification.
3. Make its failure message actionable (file, command, remediation).
4. Update this table and get maintainer approval before enabling it in branch protection.
5. Never use `|| true` to hide a failing test; classify the result explicitly and gate on the classification.


## Trigger reduction (2026-12-15)

The following workflows previously ran on every PR and accounted for most of
the red history. They now run only on a schedule or via `workflow_dispatch`:
`e2e.yml`, `lighthouse.yml`, `size-limit.yml`, `perf-harness.yml`,
`source-roots.yml`, `openapi-gate.yml`, `vercel-preview.yml`.

They are not required checks. Their failures are tracked in the engineering
backlog; this change removes noise from contributor PRs without hiding the
checks from maintainers, who can still run them manually.
