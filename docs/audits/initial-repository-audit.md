# Initial repository audit — Soroban CrashLab

**Audit date:** 2026-12-14
**Branch:** `rebuild/product-foundation` (created from `main` at `2d724ff5`; `main` untouched)
**Auditor role:** principal architect / Rust + Soroban security engineer
**Method:** recursive source inspection, direct builds, test execution, CI/workflow review,
GitHub read-only API checks. Findings below are evidence-backed; claims that could not be
verified are marked as such. No capability is described as implemented unless it was
observed in code or executed locally.

> Product identity note: the owner approved **Faultline** as the new product name on
> 2026-12-14. Branding changes are applied progressively. Existing paths are preserved.

---

## 1. Existing architecture (verified)

The repository is a pnpm workspace with a separate Cargo workspace rooted at `contracts/`:

| Component | Path | Verified role |
|---|---|---|
| Cargo workspace | `contracts/Cargo.toml` | Members: `crashlab-core`, `soroban-example`, `tests/regression_harness`. `soroban-sdk = "22.0.0"`, no `rust-version`, no repo-root `rust-toolchain.toml`. |
| Fuzzing engine + CLI | `contracts/crashlab-core/` | ~45,300 lines of Rust across `src/` and `tests/`. Eight binaries (six declared + two auto-discovered). |
| Example contract | `contracts/soroban-example/` | Real token contract, `crate-type = ["cdylib"]`, SDK 22.0.11 resolved. Native `Env::register` tests. |
| Web dashboard | `apps/web/` | Next.js 16 / React 19, ~287k lines of TS/TSX, ~130 pages, ~187 API routes. |
| CI/CD | `.github/workflows/` | 33 workflow files; `ci.yml` is a retired placeholder. |
| Composite action | `action/` | Real regression-gate action, checksum-verified CLI install, self-tested. |
| Documentation | `docs/` | ~100 documents, 14 ADRs, reproducibility contract, ops runbooks. |
| Backlog tooling | `scripts/roadmap/`, `ops/`, `.ops/` | Local issue catalogues and publication scripts. |

Data flow as actually implemented:

```text
CLI (crashlab run start)
  → SeededPrng → havoc/boundary/enum/ScVal mutators  (byte-level seed stream)
  → ContractRunner chosen by CRASHLAB_RUNNER
      mock (default) → fabricates CrashSignature from payload bytes
      host (feature-gated) → soroban-sdk testutils + real WASM
      rpc  (feature-gated) → stub; fabricates "rpc-success"
  → taxonomy + signature_hash → CaseBundle JSON → checkpoint / corpus / fixtures
  → Next.js API routes  ←  in-memory mock fixtures (no engine→web path in this checkout)
```

---

## 2. Findings

Severity reflects impact on the stated goal (credible Soroban adversarial testing), not
CVSS. IDs are stable and referenced by the backlog.

### AUD-001 — CRITICAL — Default campaigns do not execute a contract

- **Component:** `contracts/crashlab-core/src/runner.rs`, `src/bin/crashlab.rs`
- **Evidence:** `create_runner()` returns `MockRunner` when `CRASHLAB_RUNNER` is unset
  (`runner.rs:179–184`). `MockRunner::run_seed` (`runner.rs:94–107`) returns
  `category: "runtime-failure"` and a signature hash computed as a wrapping sum of the
  payload bytes. The work loop calls it at `crashlab.rs:1514`. Seeds are synthesised from
  a PRNG stream (`crashlab.rs:1196–1211`), not loaded from a contract.
- **Consequence:** A default `crashlab run start` reports "failures" and "unique signatures"
  that are artefacts of a checksum formula. No contract behaviour is observed. The
  README's core promise is therefore not met by the default path.
- **Recommendation:** Make real WASM execution the default once AUD-002 is fixed; keep
  `mock` as an explicitly labelled simulation mode for tests only.
- **Verification:** An integration test that builds a contract, runs it through the host
  runner, and asserts a real host trap — not a fabricated category.

### AUD-002 — CRITICAL — The only real WASM runner does not compile

- **Component:** `contracts/crashlab-core/src/host_runner.rs` (1,186 lines)
- **Evidence:** The file is gated by `#![cfg(feature = "host-runner")]` (`line 54`) and
  uses real host APIs — `env.register_contract_wasm(None, wasm)` (208, 312),
  `env.try_invoke_contract` (522–526), budget diagnostics (561–563). However
  `cargo +1.88.0 check --features host-runner` fails with **13 compile errors**:
  missing imports `BudgetTargeter` / `ConsumptionSample` (used at 84, 193, 215, 263),
  `ObservedInvocation` vs `String` type mismatches (624–631, 659), and an `if` without
  `else` (742–744).
- **Consequence:** Feature-gated host execution is dead code. The architecture document's
  claim that host mode is "Real when feature enabled" (`docs/ARCHITECTURE.md:78`) is not
  true on this tree.
- **Recommendation:** Repair the compile errors, add `--features host-runner` to required CI,
  and add a real compiled-WASM integration test.
- **Verification:** `cargo test --features host-runner` passes and a WASM trap is observed.

### AUD-003 — HIGH — RPC runner is an explicit stub

- **Component:** `src/rpc_runner.rs`
- **Evidence:** `submit_transaction` / `poll_transaction` return
  `"RPC submit not implemented"` (412–428). `execute_rpc` (438–474) makes no network call:
  empty payload → `"rpc-empty-payload"`, `0xFF` → fake timeout, everything else →
  hardcoded `"rpc-success"` with comment "This is a simplified implementation".
  The mockito tests (674–722) only assert that a URL is stored.
- **Consequence:** RPC mode cannot support real contract testing. Findings from it would
  be fabricated.
- **Recommendation:** Either implement real RPC submission/polling or mark the mode as
  non-functional and exclude it from user-facing claims.
- **Verification:** A test that submits to a local mock RPC and observes a real transaction
  response.

### AUD-004 — HIGH — Default failure classification labels bytes, not behaviour

- **Component:** `src/taxonomy.rs`
- **Evidence:** `classify_failure` (238–254) branches on `payload.is_empty()`,
  `payload.len() > 64`, a hardcoded enum marker, then `match payload[0]` byte ranges:
  `0x00..=0x1F → Xdr`, `0x20..=0x5F → State`, `0x60..=0x9F → Budget`, `0xA0..=0xFF → Auth`.
  `classify_host_diagnostics` (165–179) does map real host errors but is not used by the
  default `classify()` path. No `Severity` type exists anywhere under `contracts/**/*.rs`.
- **Consequence:** "Auth failure" findings can be produced by a byte value, not an
  authorization failure. This is precisely the "do not classify every failure as a
  vulnerability" error the brief warns about.
- **Recommendation:** Derive classification from observed host results (`HostInvocationOutcome`),
  keep input-rejection classes distinct from contract failures, and add a severity model.
- **Verification:** Same seed under host mode produces the class observed from the host,
  and a normal rejected input is never labelled critical.

### AUD-005 — HIGH — Replay does not re-execute

- **Component:** `src/replay.rs`
- **Evidence:** `replay_seed_bundle_checked` (90–113) calls `classify(&bundle.seed)` and
  `classify_failure(&bundle.seed)`; it compares stored class/signature against
  re-derived values. CLI help (`crashlab.rs:6`) calls this "replay one persisted seed bundle
  end to end".
- **Consequence:** Reproducibility evidence is self-consistency of a hash function, not
  reproduction of contract behaviour. The reproducibility contract's WASM-hash axis
  (`docs/reproducibility-contract.md:62`) describes a check that does not re-execute WASM.
- **Recommendation:** Add host-backed replay that re-executes the recorded seed against the
  recorded WASM hash and compares observed diagnostics.
- **Verification:** Replay after deliberately mutating the WASM yields a mismatch.

### AUD-006 — MEDIUM — Checkpoint crash-consistency documentation overstates the code

- **Component:** `src/checkpoint.rs`
- **Evidence:** Module docs (24–29) claim "fsync the file, atomic-rename over the target,
  then fsync the parent directory" and fallback to the previous valid generation. The
  implementation writes via temp-file + rename (312–334) but contains **no fsync**;
  `load_checkpoint_file` (341–361) sets `recovered: false` and returns `CrcMismatch` on a
  torn file with no previous-generation fallback.
- **Consequence:** Power-loss durability is not guaranteed despite documentation.
- **Recommendation:** Implement fsync + generation fallback, or correct the docs precisely.
- **Verification:** Fault-injection test with a truncated newest generation recovers the
  previous valid checkpoint.

### AUD-007 — MEDIUM — "XDR-aware" mutation uses a hand-rolled partial codec

- **Component:** `src/scval_mutator.rs`, `src/havoc.rs`, `src/enum_flip.rs`
- **Evidence:** `scval_mutator.rs:12–16` states its `ScValCodec` "is not a full XDR
  implementation". Discriminants are hardcoded (143–157); decode failures fall back to
  `byte_flip` (415–435, `havoc.rs:402–406`). `enum_flip.rs` uses hardcoded markers
  `0xE0`, `[0,1,2,3]`, `[0x7F,0x80,0xFE,0xFF]` (11–13). `stellar-xdr` is not used for decode.
- **Consequence:** Type-aware generation covers a self-defined subset only; malformed and
  contract-spec-typed inputs are not systematically explored.
- **Recommendation:** Introduce spec-aware generation using the contract spec / real XDR,
  with explicit purpose and tests per strategy.
- **Verification:** Generated inputs are valid XDR for declared argument types and invalid
  encodings are deliberately tagged as such.

### AUD-008 — HIGH — Toolchain and WASM build workflow are stale

- **Component:** repository root, `contracts/`, `scripts/contracts/build-soroban-example.sh`
- **Evidence:** No root `rust-toolchain.toml`; default toolchain is Rust 1.81.0, which
  cannot build the workspace (`zeroize_derive`/`base64ct` require edition2024). The build
  script uses `cargo build --target wasm32-unknown-unknown`. Official Soroban documentation
  (checked via Context7, `/stellar/rs-soroban-sdk`) states only `wasm32v1-none` is supported
  by the runtime, `wasm32-unknown-unknown` is unsupported on Rust ≥ 1.82, and contracts
  must be built with `stellar contract build`. Current stable SDK is **30.0.0**; the repo
  pins **22.0.0** (resolved 22.0.11) — eight majors behind. Locally, `stellar contract build`
  with Rust `stable` (1.94) produced a valid 7,542-byte `soroban_example.wasm` with 16 exports;
  with 1.81 it failed.
- **Consequence:** Documented setup fails on a clean machine with the declared toolchain.
- **Recommendation:** Pin a Rust toolchain that supports `wasm32v1-none`, use
  `stellar contract build`, and plan a separately validated SDK 22 → 30 migration.
- **Verification:** Fresh clone + documented commands produce a WASM artifact and pass tests.

### AUD-009 — CRITICAL (CI) — No WASM validation in CI; `ci.yml` is a placeholder

- **Component:** `.github/workflows/`
- **Evidence:** `ci.yml:11–16` contains one `placeholder` job whose only step echoes
  "CI gates retired". Repo-wide grep found no `wasm32`, `stellar contract`, or `.wasm`
  build/execute step in any workflow. `regression-suite.yml:65` runs the native CLI with
  `|| true` and classifies afterwards. The local `scripts/contracts/build-soroban-example.sh`
  is not referenced by any workflow. ROADMAP-026 in `scripts/roadmap/issues.json:385–396`
  ("CI job build soroban example wasm") is still open work.
- **Consequence:** The project has no automated guarantee that any contract is built or
  executed. Native unit tests are the only real coverage.
- **Recommendation:** Add a required `wasm.yml` that builds with `stellar contract build`,
  validates the artifact, and executes it through the host runner.
- **Verification:** A deliberately broken contract must fail the WASM workflow.

### AUD-010 — HIGH — `nightly-health.yml` is stored as base64 and is invalid

- **Component:** `.github/workflows/nightly-health.yml`
- **Evidence:** The file is a single base64 line (16,297 chars). Decoding reveals corrupted
  tokens: `desscription:`, `HEALTH_LABER_PREFIX`, `$wubiltops.event.inputs...`, `GHIT_TOKEN`,
  `import json, os, urllib_request, datetime, re`, `urllib_request.Request(...)`.
- **Consequence:** The intended nightly health automation cannot run.
- **Recommendation:** Restore valid YAML/Python from an earlier commit or rewrite minimally.
- **Verification:** YAML parse and actionlint pass; a dry-run produces a report.

### AUD-011 — MEDIUM — Action-pin gate gives false assurance

- **Component:** `scripts/check-action-pins.sh`, `.github/workflows/action-pins.yml`
- **Evidence:** 32 `uses: …@vN` refs exist in 5 workflows (`codeql.yml`, `coverage.yml`,
  `docker-build.yml`, `e2e.yml`, `mutation.yml`). The gate's regexes (`:29`, `:52`) only
  match hex refs, so the script prints "All action pins are 40-character SHAs" while those
  mutable refs remain. All 19 SHA pins that do exist resolve to real commits.
- **Consequence:** Supply-chain pinning is weaker than reported.
- **Recommendation:** Pin all actions to immutable SHAs and make the gate reject `@vN`.
- **Verification:** Introduce a `@v4` ref in a scratch branch and confirm the gate fails.

### AUD-012 — MEDIUM — PR preview deploys untrusted code with deployment secrets

- **Component:** `.github/workflows/vercel-preview.yml`
- **Evidence:** Triggers on all `pull_request` events (`:4–5`), checks out PR head (`:24`),
  installs `vercel@latest` unversioned (`:37`), and deploys using `VERCEL_TOKEN`,
  `SENTRY_AUTH_TOKEN` and related secrets (`:46–67`). The only guard is a job-level
  `if: secrets.VERCEL_TOKEN != ''` (`:20`) plus GitHub's default fork-secret withholding.
- **Consequence:** Safety depends on a platform default, not an explicit fork guard.
- **Recommendation:** Add an explicit `github.event.pull_request.head.repo.full_name ==
  github.repository` guard; pin the Vercel CLI version; use least-privilege tokens.
- **Verification:** Fork PR preview is skipped with an explicit log message.

### AUD-013 — CRITICAL (frontend) — TypeScript build is broken

- **Component:** `apps/web/`
- **Evidence:** `pnpm exec tsc --noEmit` fails with **171 diagnostics**, including
  `src/app/api/secrets/routes.ts:4` (missing `@/lib/security/secrets/server`),
  `src/app/dev-tools/onboarding/page.tsx:6` (missing `@heroicons/react/24/outline`),
  `src/components/a11y/ScreenReaderAnnouncer.tsx:31` (`useRef` not imported),
  `src/lib/artifact-security/quarantine/QuarantineManager.ts:10` (missing `uuid`).
- **Consequence:** `web-gate.yml` cannot be a required check; the production build is not
  demonstrably healthy.
- **Recommendation:** Fix errors module by module; do not disable checks.
- **Verification:** `tsc --noEmit`, lint, unit tests and production build all pass.

### AUD-014 — HIGH — Dashboard has no engine data path; mock is not prominent

- **Component:** `apps/web/src/`, `.env.local`
- **Evidence:** `NEXT_PUBLIC_API_URL` is empty and `NEXT_PUBLIC_ENABLE_MOCK_DATA=true` in the
  local config. `InMemoryRunDriver` seeds itself with `buildMockRuns()` from
  `src/fixtures/runs.ts`. No Rust HTTP server exists; `reqwest` is used only for Stellar RPC
  (`rpc_runner.rs`), and no Rust→web POST was found. Mock state is shown in Settings
  (`src/app/settings/page.tsx:76–78`) but not on the dashboard chrome.
- **Consequence:** Metrics shown on the dashboard are synthetic. A user can mistake them
  for fuzzing results.
- **Recommendation:** Define a versioned report schema, emit it from the CLI, import it in
  the API, and show a persistent "MOCK DATA" indicator when no backend is configured.
- **Verification:** Import a real CLI report and observe identical numbers in the UI.

### AUD-015 — MEDIUM — Integration surfaces are partially stubbed

- **Component:** `apps/web/src/lib/integrations/`
- **Evidence:** `sentry-store.ts:36–60` serves "deterministic sample crash reports until a
  real Sentry sync exists"; `testSentryConnection` only string-checks the DSN;
  `api/integrations/prometheus/health/route.ts:26–29` hardcodes `isHealthy = true` with
  comment "Simulated health check"; webhook delivery performs real `fetch` but storage is
  mocked.
- **Consequence:** README's "Integrations hub" overstates what works.
- **Recommendation:** Relabel stubs clearly or implement real checks with timeouts.
- **Verification:** A real Sentry/Prometheus failure is reflected in the UI.

### AUD-016 — HIGH — README and legal files are inaccurate or missing

- **Component:** `README.md`, repository root
- **Evidence:** README instructs `chmod +x deploy-testnet.sh && ./deploy-testnet.sh`
  (`:171–181`), but no such file exists (only `report-size.sh`). README links `[LICENSE](LICENSE)`
  and claims MIT (`:8`, `:328–330`); `scripts/check-doc-links.mjs:44–48` allowlists the broken
  link, and no LICENSE or CODE_OF_CONDUCT.md is tracked.
- **Consequence:** A contributor cannot follow the documented deploy step; licensing is
  ambiguous for a project soliciting contributions.
- **Recommendation:** Rewrite README from verified behaviour; add LICENSE and
  CODE_OF_CONDUCT.md after owner chooses the licence (gated decision).
- **Verification:** Every command in the quickstart works from a clean checkout.

### AUD-017 — MEDIUM — Duplicate ADR number; link gate cannot detect it

- **Component:** `docs/adr/`
- **Evidence:** Both `0012-capability-driven-ui-gating.md` and
  `0012-keyset-pagination-snapshot-consistency.md` declare `# ADR 0012: ...`. The index
  labels one "ADR-0012b" but the filename keeps `0012-`. `scripts/check-doc-links.mjs:127–133`
  only checks that ADR files are linked, not that numbers are unique.
- **Recommendation:** Renumber one ADR to 0014 and extend the link check to assert uniqueness.
- **Verification:** `node scripts/check-doc-links.mjs` fails on a duplicate number.

### AUD-018 — MEDIUM — Contributor branch policy is contradictory

- **Component:** `CONTRIBUTING.md`, `.github/pull_request_template.md`, generated issues
- **Evidence:** `CONTRIBUTING.md:305` says "Create branches from `main`" with
  `issue/<number>-<slug>` naming. All 140 generated issues in
  `scripts/roadmap/issues.json` say "Open one PR per issue targeting `main`". The PR
  template does not state a target branch at all.
- **Consequence:** Contributors following different documents will target conflicting branches.
- **Recommendation:** Update all three to the approved integration branch
  `rebuild/product-foundation` during the transformation, then to the agreed default after
  owner approval.
- **Verification:** Grep for "targeting `main`" returns no occurrences in contributor docs.

### AUD-019 — MEDIUM — Backlog sources conflict and publication records are unreliable

- **Component:** `scripts/roadmap/`, `ops/`, `.ops/`
- **Evidence:** Local backlogs contain 140 issues (`scripts/roadmap/issues.json`), 91
  (`ops/wave4-backlog.md`) and 163 rows (`ops/wave4-canonical.tsv`). The canonical files are
  pipe-delimited while `create_github_issues.sh:11,115–129` parses tabs and defaults to a
  non-existent `ops/roadmap-issues.tsv`. `.ops/pushed_wave4_issues.json` is byte-identical
  (same MD5) to the wave3 record, and both push scripts default to a record path with an
  extra `soroban-crashlab/` prefix. Remote checks show issues were genuinely published
  (#245, #250, #270, #303, #306 exist and are closed; 393 `wave3`-labelled and 153
  `wave4`-labelled issues), but the records are not trustworthy.
- **Recommendation:** Establish one canonical local backlog (`docs/roadmap/engineering-backlog.{md,json}`),
  fix the importer format, and keep a verified publication ledger.
- **Verification:** Catalog counts agree across md/json and a dry-run import resolves every row.

### AUD-020 — MEDIUM — Flaky timing-derived test assertion

- **Component:** `contracts/crashlab-core/src/health_snapshot.rs:730–750`
- **Evidence:** `cargo +stable test --workspace --all-targets` produced **929 passed, 1 failed**
  (exit 101). `snapshot_round_trips_through_a_json_line` asserts full equality on a
  `HealthSnapshot` whose `cases_per_second` is derived from wall-clock elapsed time;
  serialisation round-trip changed `1138303.927148549` → `1138303.9271485487`.
- **Consequence:** Required Rust CI can fail nondeterministically.
- **Recommendation:** Compare the rate with a relative tolerance and assert all other
  fields exactly.
- **Verification:** Repeated runs (≥10) pass consistently.

### AUD-021 — LOW — Frontend scope dwarfs the verified engine

- **Component:** `apps/web/`
- **Evidence:** ~287k lines of TS/TSX, 130 `page.tsx`, 187 `route.ts` versus one engine
  crate with ~45k lines. Several route groups are exploratory (`labs/`, `experiments/`,
  `dev-tools/`, `diagrams/`).
- **Recommendation:** Treat new dashboard work as additive only until the engine data path
  and typecheck are healthy.
- **Verification:** Each new dashboard metric maps to a real report field.

### AUD-022 — LOW — Dependency and milestone automation are effectively frozen

- **Component:** `.github/dependabot.yml`, GitHub milestones
- **Evidence:** `open-pull-requests-limit: 0` for npm, cargo and github-actions (`:20,38,51`).
  All six milestones are `open` with zero open issues despite 15–35 closed issues each.
- **Recommendation:** Re-enable scoped version updates with a review policy; close or
  re-scope stale milestones.
- **Verification:** Dependabot opens PRs in a controlled batch; milestone states match reality.

### AUD-023 — LOW — Environment documentation omits key variables

- **Component:** `apps/web/.env.example`
- **Evidence:** It documents replay-related variables only. `NEXT_PUBLIC_API_URL`,
  `RUNS_API_URL` and `NEXT_PUBLIC_ENABLE_MOCK_DATA` are referenced in code and comments but
  absent, while `src/fixtures/runs.ts:16` claims `RUNS_API_URL` is documented there.
- **Recommendation:** Add all user-facing variables with secrecy classification.
- **Verification:** `node scripts/audit-env.mjs` passes and docs match code.

---

## 3. What is genuinely implemented and tested

- Real token contract with 50 passing native tests (`cargo test -p soroban-example`).
- Deterministic PRNG, havoc/boundary/enum mutation with a golden-stream test and
  cross-platform replay-equivalence fixtures.
- Checkpoint generation/CRC, cooperative cancellation, partitioned workers, corpus
  import/export, bundle persistence, signature hashing and flaky detection — all with
  dedicated tests. (929 of 930 Rust tests passed in the baseline run.)
- A genuine composite GitHub Action with checksum-verified CLI installation and its own
  self-test.
- Extensive frontend test tooling (Vitest, Playwright functional/a11y/visual, axe, Lighthouse,
  size/perf budgets) and substantial accessibility markup — though the typecheck is broken.
- Honest, nuanced documentation in places (`docs/reproducibility-contract.md` explicitly
  records what is and is not guaranteed and that only one platform has evidence).

## 4. What is documented but not implemented, or implemented but broken

| Capability | Actual status |
|---|---|
| "Automated adversarial input generation against Soroban contracts" | Default path mutates bytes and hashes them; no contract execution. |
| "Cross auth mode testing" | `auth_matrix.rs` exists and is tested with native testutils; not wired into the default campaign path. |
| "Deterministic replay of findings" | Re-classifies seed bytes; does not re-execute WASM. |
| "Real WASM execution" | `host_runner.rs` has real host calls but does not compile when enabled. |
| "RPC runner" | Explicit stub returning fabricated success. |
| "CI export / regression tests" | Fixture export and replay of bytes work; regression meaning is synthetic under default mode. |
| "Sentry / Prometheus integrations" | Sample data and simulated health checks. |
| "Deploy to testnet via script" | Script does not exist. |
| "CrashLab CLI doctor/dev/onboard" | `tools/cli` exists and is separate from the Rust engine CLI. |

## 5. Dependency and compatibility status

- `soroban-sdk` 22.0.0 was required at audit time (22.0.11 resolved). It has since been upgraded to 26.x on the development branch; current stable is 30.0.0.
  Official support policy: the two most recent majors receive security fixes.
- Current SDK requires Rust 1.91.0 in its own workspace and builds only for
  `wasm32v1-none` via `stellar contract build`; stellar-cli major must be ≥ SDK major.
  Locally installed stellar CLI 26.1.0 satisfies that for SDK 22.
- Default Rust 1.81.0 cannot compile the workspace. Rust `stable` (1.94.0) can.
- Frontend pins Next.js 16.3.5, React 19.2.3, pnpm 10.30.2; lockfile v9.

## 6. Prioritised remediation plan

1. **P0** Repair `host_runner.rs`; add a real compiled-WASM integration test; make host
   execution the default and mock explicitly labelled. (AUD-001, AUD-002)
2. **P0** Add required Rust and WASM CI workflows; remove placeholder `ci.yml`; repair
   `nightly-health.yml`; enforce real action pinning. (AUD-009–AUD-012)
3. **P0** Fix the 171 TypeScript errors so the web gate can be required. (AUD-013)
4. **P1** Fix classification and replay to use observed host results; add a severity model.
   (AUD-004, AUD-005)
5. **P1** Pin the toolchain and WASM build path; plan the SDK 22 → 30 migration. (AUD-008)
6. **P1** Add a versioned engine→web report schema and a visible mock indicator. (AUD-014)
7. **P2** Correct docs, licensing, ADR numbering, branch policy and the local backlog.
   (AUD-016–AUD-019, AUD-023)
8. **P2** Fix flaky test, RPC stub labelling, checkpoint docs, integration stubs, milestone
   and dependabot policy. (AUD-003, AUD-006, AUD-015, AUD-020, AUD-022)

## 7. Verification methods used

- `git status`, `git log`, `git ls-files` for repository state and tracking hygiene.
- `cargo +stable test --workspace --all-targets` → 929 passed / 1 failed (log:
  `/tmp/opencode/rust-test-baseline.log`).
- `cargo +stable fmt --all -- --check` → formatting diffs present.
- `cargo check` with 1.81 (fails), 1.88 (default features pass), and with
  `host-runner` / `rpc-runner` (13 errors).
- `stellar contract build --manifest-path contracts/soroban-example/Cargo.toml`
  with `RUSTUP_TOOLCHAIN=stable` → valid 7,542-byte WASM, 16 exports, hash
  `d867dfffa701b03e2ea35fe1f4d28679c93f08660ecffdb7d5ec92261f7d3ac5`.
- `pnpm exec tsc --noEmit` in `apps/web` → 171 errors.
- Read-only GitHub API queries for issues, labels, milestones, branches and workflow state.
- Context7 queries against `/stellar/rs-soroban-sdk` and `/stellar/rs-soroban-env` for the
  official target/toolchain/version requirements.
