# Soroban Faultline — transformation completion report

**Date:** 2026-12-14
**Branch:** `rebuild/product-foundation`
**Base:** `main` at `2d724ff5` (unchanged locally and remotely)
**Scope:** discovery, foundation, real WASM execution, CI, documentation, backlog and publication
**Status:** development branch is the repository default; PR #2458 to `main` opened after owner approval, not merged

---

## A. Product identity

Nine candidates were evaluated: Faultline, Tinderbox, Kiln, Sabot, Rig, Bruise,
Crashbox, Seismograph and Wedge. Anvil, Crater, Forge and Crucible were rejected
for collisions with Foundry, the Rust compiler regression tool, and existing
security tooling. GitHub repository search was actually run for three names:
`faultline` (751 repos), `kiln` (2,800) and `tinderbox` (160). Domain checks were
inconclusive and are not claimed.

The temporary internal codename was **Project Kestrel**. The owner approved
**Faultline** as the public name on 2026-12-14, with "stabilise in place" as the
architecture approach. The product is published as **Soroban Faultline**;
existing repository paths and GitHub URLs are deliberately unchanged. The naming
ADR is [`0015-product-identity-faultline.md`](../adr/0015-product-identity-faultline.md).
Alternatives: Tinderbox, then Kiln.

No GitHub organisation or repository rename was performed; that is a separate
owner decision.

## B. Repository audit

Full report: [`initial-repository-audit.md`](initial-repository-audit.md).

Headline findings:

- **AUD-001 (critical):** the default campaign never executed a contract.
  `MockRunner` fabricated `runtime-failure` signatures from a payload checksum.
- **AUD-002 (critical):** the only real WASM runner, `host_runner.rs`, was
  feature-gated and failed to compile with 14 errors.
- **AUD-003/004/005 (high):** RPC runner was an explicit stub; default failure
  classification labelled bytes; "replay" re-derived a hash instead of
  re-executing.
- **AUD-008 (high):** stale toolchain (Rust 1.81), obsolete
  `wasm32-unknown-unknown` build target, SDK 22.0.0 vs current 30.0.0.
- **AUD-009 (critical CI):** `ci.yml` was a one-step placeholder; no workflow
  built or executed WASM.
- **AUD-010/011 (CI):** `nightly-health.yml` was a corrupted base64 blob; the
  action-pin gate ignored 32 mutable `@vN` refs while reporting all pins valid.
- **AUD-013 (critical frontend):** 171 TypeScript errors; no engine-to-web data
  path; dashboard served deterministic fixtures with mock state visible only in
  settings.
- **AUD-016/017/018/019:** missing LICENSE (resolved with MIT) and Code of Conduct, duplicate ADR
  0012 numbering, conflicting branch policy, and three conflicting local backlog
  catalogues.
- **AUD-020:** a flaky test asserted exact equality on a wall-clock-derived float.

GitHub's push hook also reported **122 Dependabot vulnerabilities on `main`**
(10 critical, 24 high, 77 moderate, 11 low). This has not been remediated here.

## C. Repository transformation

The approved approach was to stabilise in place: every existing path was kept.
No files were deleted from `main`; one ADR was renamed to resolve a duplicate
number.

**Created**

- `rust-toolchain.toml` — Rust 1.95.0, `rustfmt`, `clippy`, `wasm32v1-none`.
- `docs/audits/initial-repository-audit.md`
- `docs/audits/transformation-completion-report.md`
- `docs/CI_REQUIRED_CHECKS.md`
- `docs/adr/0015` … `0019` (identity, toolchain, execution modes, branch policy, report schema)
- `docs/roadmap/README.md`, `engineering-backlog.{md,json}`, `publication-ledger.json`
- `contracts/crashlab-core/tests/wasm_execution.rs`
- `CODE_OF_CONDUCT.md`
- `.github/workflows/rust-quality.yml`, `.github/workflows/wasm.yml`
- `scripts/roadmap/generate_engineering_backlog.py`, `publish_engineering_backlog.py`

**Modified**

- `contracts/crashlab-core/src/host_runner.rs` — repaired and hardened.
- `contracts/crashlab-core/src/health_snapshot.rs` — flaky assertion fixed.
- `contracts/crashlab-core/src/checkpoint.rs` — documentation corrected to match code.
- `scripts/contracts/build-soroban-example.sh` — now uses `stellar contract build`.
- `README.md`, `CONTRIBUTING.md`, PR and issue templates, ADR index and contributor docs.
- 33 workflow files had action refs pinned to verified commit SHAs.
- `nightly-health.yml`, `ci.yml`, `vercel-preview.yml`, `e2e.yml` repaired/hardened.
- `scripts/check-action-pins.sh` now rejects mutable refs.
- `cargo fmt --all` and machine-applicable Clippy fixes across the Rust workspace.

**Renamed**

- `docs/adr/0012-capability-driven-ui-gating.md` → `0014-capability-driven-ui-gating.md`
  (duplicate 0012 resolved; links updated).

**Architecture decisions:** ADRs 0015–0019. Migration note: no path migration
was needed; issue ENG-054 documents the CrashLab → Faultline naming change.

## D. Technical implementation

### WASM execution — the main milestone

`host_runner.rs` now compiles with `--features host-runner` and executes real
WASM through `soroban-sdk` testutils / `soroban-env-host`:

- restored missing `BudgetTargeter` / `ConsumptionSample` imports;
- mapped host errors from the actual `soroban_sdk::Error`, not from diagnostics;
- fixed `ObservedInvocation` return-type mismatches and the missing `else`;
- added `validate_wasm_artifact()` so malformed artifacts produce
  `RunnerError::Misconfigured` instead of reaching the host;
- corrected stale tests to assert observed host diagnostics (a fresh build
  reports a typed `contract-2`, the older fixture a guest `Context`/`Abort`
  trap — both are real host outcomes);
- removed process-global env mutation from the fee-threshold test, which had
  made signature hashes nondeterministic under parallel execution.

A new integration test, `tests/wasm_execution.rs`, exercises both the bundled
fixture and a freshly compiled artifact from `CRASHLAB_CONTRACT_WASM`.

Verified artifact (built with the pinned toolchain):

```text
contracts/target/wasm32v1-none/release/soroban_example.wasm
sha256 29b85c3ae56ffc192e9130a3982397efdbe641771327aedf902cd21ebac7118f
16 exported functions
```

### Other changes

- **Mutation / stateful / auth:** no new strategies were implemented in this
  pass. The audit found the existing partial ScVal codec and fixed scenarios;
  meaningful improvements are scoped as ENG-020–027 rather than added
  indiscriminately.
- **Failure classification:** host classification is now exercised and tested,
  but the default campaign path still classifies payload bytes. Making
  host-derived classification the default is ENG-010.
- **Reproducibility:** fixed the flaky wall-clock-derived assertion; corrected
  checkpoint documentation to state that fsync and generation fallback are not
  implemented (ENG-029).
- **CLI / frontend / benchmarking:** no functional changes. They are covered by
  ENG-033–036, ENG-037–041 and ENG-047–049 respectively.

## E. CI/CD

**Created:** `rust-quality.yml` (fmt, locked check/test/doctest, host feature
check, report-only Clippy) and `wasm.yml` (pinned toolchain and Stellar CLI,
`stellar contract build`, artifact validation, host unit tests, compiled-WASM
integration test, artifact upload).

**Repaired:** `nightly-health.yml` (valid workflow replacing corrupted base64),
`ci.yml` (documented pointer instead of fake green), `vercel-preview.yml`
(explicit fork guard, pinned Vercel CLI 69.1.0), `e2e.yml` (permissions and
development-branch triggers), `check-action-pins.sh` (rejects mutable refs;
allows shared SHAs only within one repository).

**Security controls:** all remote action refs resolved to immutable SHAs that
exist; least-privilege permissions declared; no secrets exposed to untrusted PR
code by the preview workflow; gitleaks reports no leaks across 1,114 commits.

**Required status checks:** proposed in `docs/CI_REQUIRED_CHECKS.md`. Branch
protection has **not** been enabled — that requires maintainer action. `web-gate`
cannot be required until the 171 TypeScript errors are fixed.

**Actual CI results:** the new workflows were validated locally and their YAML
parses, but they were **not executed on GitHub Actions** during this engagement;
no workflow-run URL is claimed.

## F. Testing

| Check | Result |
|---|---|
| `cargo fmt --all -- --check` | PASS |
| `cargo check --workspace --all-targets --locked` | PASS |
| `cargo test --workspace --all-targets --locked` | PASS — 1,090 tests |
| `cargo test --workspace --doc --locked` | PASS |
| `cargo check -p crashlab-core --features host-runner --locked` | PASS |
| `cargo test -p crashlab-core --features host-runner --locked` with fresh WASM | PASS — 1,113 tests |
| `cargo test -p crashlab-core --features host-runner --test wasm_execution` | PASS — 2 tests |
| `bash scripts/contracts/build-soroban-example.sh` | PASS |
| `node scripts/check-doc-links.mjs` | PASS |
| `bash scripts/check-action-pins.sh` | PASS |
| `gitleaks detect --config .gitleaks.toml` | PASS — no leaks |
| `pnpm --dir apps/web exec tsc --noEmit` | FAIL — 171 errors (pre-existing) |
| `pnpm --dir apps/web run lint` | FAIL — unused-variable errors (pre-existing) |
| Frontend production build / e2e | NOT EXECUTED (blocked by typecheck/lint) |
| GitHub Actions workflow runs | NOT EXECUTED |

All Rust checks used the pinned Rust 1.95.0 toolchain. The baseline before this
work was 929 passed / 1 failed; the failing test is now fixed.

## G. Documentation

- README rewritten as Soroban Faultline with verified status, a working
  quickstart, real observed output, architecture, known limitations and roadmap.
- `docs/audits/initial-repository-audit.md` — 24 evidence-backed findings.
- `docs/CI_REQUIRED_CHECKS.md` — required, report-only, scheduled and
  release-only checks.
- ADRs 0015–0019; duplicate 0012 renumbered; doc-link gate passes.
- `CONTRIBUTING.md` and PR/issue templates now specify the development branch.
- `docs/roadmap/` is the canonical backlog with a regeneration script and QC notes.
- `CODE_OF_CONDUCT.md` and MIT `LICENSE` added after owner approval (ENG-001 / issue #2400 closed).

## H. GitHub community infrastructure

- Development branch created from untouched `main` and pushed:
  `rebuild/product-foundation`.
- PR [#2458](https://github.com/SorobanCrashLab/soroban-crashlab/pull/2458) was opened from `rebuild/product-foundation` to `main` after owner approval. It has not been merged.
- **58 issues published**, verified on GitHub with a deduplicated ledger at
  `docs/roadmap/publication-ledger.json`. Issue numbers run from #2400 to #2457.
  Samples: [#2400](https://github.com/SorobanCrashLab/soroban-crashlab/issues/2400),
  [#2418](https://github.com/SorobanCrashLab/soroban-crashlab/issues/2418),
  [#2437](https://github.com/SorobanCrashLab/soroban-crashlab/issues/2437),
  [#2457](https://github.com/SorobanCrashLab/soroban-crashlab/issues/2457). Issues #2400 (MIT licence) and #2413 (SDK migration) were closed after completion; 56 remain open.
- **11 milestones created**, one per roadmap pillar (e.g. `M-Verified WASM Execution`).
- Existing labels were reused through an explicit mapping; no duplicate label
  scheme was introduced. Issue templates and PR template updated.
- Duplicate check against the 11 open issues found no overlap.

## I. Remaining work

**Critical blockers**

1. Default campaign still uses mock; host mode must become the default (ENG-009).
2. Default failure classification still labels bytes (ENG-010).
3. Frontend typecheck and lint are broken, so the web gate cannot be required
   (ENG-002–005).
4. Repository has 122 known Dependabot vulnerabilities on `main`, 10 critical.

**High-priority debt**

- Replay does not re-execute WASM (ENG-028); no registry of artifact hashes in
  findings (ENG-014).
- RPC remains fabricated (ENG-018); no real resource isolation (ENG-017).
- No engine-to-web report schema (ENG-037); mock state not prominent (ENG-038).
- SDK 22 → 30 migration unvalidated (ENG-013).
- Stale milestones (ENG-046), inconsistent legacy backlog
  catalogues (ENG-007).

**Known limitations**

- Mutation is mostly byte-level havoc with a hand-written partial ScVal codec.
- Checkpoint writes do not fsync and have no previous-generation fallback.
- Only one platform has recorded reproducibility evidence.
- No benchmark results exist; comparisons are not measured.
- GitHub Actions runs for the new workflows were not observed in this session.
- Branch protection was not configured.

**Recommended next milestones:** M-Verified WASM Execution, M-Repository
Foundation, M-Engine Reliability, then M-Frontend & Reporting.

## J. Final repository links

| Item | Link |
|---|---|
| Development branch | https://github.com/SorobanCrashLab/soroban-crashlab/tree/rebuild/product-foundation |
| README | https://github.com/SorobanCrashLab/soroban-crashlab/blob/rebuild/product-foundation/README.md |
| Initial audit | https://github.com/SorobanCrashLab/soroban-crashlab/blob/rebuild/product-foundation/docs/audits/initial-repository-audit.md |
| This report | https://github.com/SorobanCrashLab/soroban-crashlab/blob/rebuild/product-foundation/docs/audits/transformation-completion-report.md |
| Architecture | https://github.com/SorobanCrashLab/soroban-crashlab/blob/rebuild/product-foundation/docs/contributors/architecture.md |
| Backlog (MD) | https://github.com/SorobanCrashLab/soroban-crashlab/blob/rebuild/product-foundation/docs/roadmap/engineering-backlog.md |
| Backlog (JSON) | https://github.com/SorobanCrashLab/soroban-crashlab/blob/rebuild/product-foundation/docs/roadmap/engineering-backlog.json |
| Publication ledger | https://github.com/SorobanCrashLab/soroban-crashlab/blob/rebuild/product-foundation/docs/roadmap/publication-ledger.json |
| Published issues | https://github.com/SorobanCrashLab/soroban-crashlab/issues |
| Rust CI workflow | https://github.com/SorobanCrashLab/soroban-crashlab/blob/rebuild/product-foundation/.github/workflows/rust-quality.yml |
| WASM CI workflow | https://github.com/SorobanCrashLab/soroban-crashlab/blob/rebuild/product-foundation/.github/workflows/wasm.yml |
| CI gate policy | https://github.com/SorobanCrashLab/soroban-crashlab/blob/rebuild/product-foundation/docs/CI_REQUIRED_CHECKS.md |
| Pull request to `main` | [#2458](https://github.com/SorobanCrashLab/soroban-crashlab/pull/2458) — open, `rebuild/product-foundation` → `main`, links all 58 published issues (56 remain active; ENG-001 and ENG-013 were completed and closed) |
