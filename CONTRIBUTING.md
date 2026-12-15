# Contributing to Soroban CrashLab

Thanks for contributing. This project is maintainer-first and contributor-friendly: we optimize for clear issue scope, reproducible changes, and fast review cycles.

## Local setup checklist

These steps assume a brand-new contributor machine. After completing them,
you should be able to run the web verification commands and the Rust test
suite in under 20 minutes on a typical broadband connection.

### 0. Quick Start with the CLI (Recommended)

The CrashLab CLI provides a unified interface for development tasks:

```bash
# Check your environment
pnpm run doctor

# Start the development server
pnpm run dev

# Run tests
pnpm run test

# Interactive onboarding
pnpm run onboard
```

See [docs/contributors/cli-guide.md](docs/contributors/cli-guide.md) for full CLI documentation.

### 1. Install Git

Make sure `git` is available in your shell:

```bash
git --version
```

If the command is missing, install Git from your operating system package
manager or from git-scm.com before continuing.

### 2. Install Node.js and pnpm

The frontend in `apps/web` targets Node.js 22+ and pnpm 10+.

Verify your versions:

```bash
node -v
pnpm -v
```

If either command is missing, install Node.js 22 LTS and enable pnpm with
`corepack enable` before continuing.

### 3. Install Rust and Cargo

The core crate in `contracts/crashlab-core` uses the stable Rust toolchain.

Verify your versions:

```bash
rustc -V
cargo -V
```

If either command is missing, install Rust with `rustup` and keep the
default stable toolchain selected.

### 4. Optional: install GitHub CLI

`gh` is not required to run the app or tests locally, but it is useful for
Wave issue/PR workflows and the repository scripts under `scripts/`.

```bash
gh --version
gh auth status
```

If you do not plan to use the GitHub automation scripts yet, you can skip
this step.

Maintainers use `scripts/check-sla.sh` and `scripts/backlog-freshness-review.sh`
as described in [`MAINTAINER_WAVE_PLAYBOOK.md`](MAINTAINER_WAVE_PLAYBOOK.md).

### 5. Install frontend dependencies

From the repo root, install the workspace once:

```bash
pnpm install --frozen-lockfile
```

Use `pnpm add` or `pnpm install` later only when you intentionally need to
update dependencies or the lockfile.

### 6. Run web verification

Use the same checks referenced by the maintainer playbook:

```bash
pnpm --dir apps/web run test
pnpm --dir apps/web run lint
pnpm --dir apps/web run build
```

To start the local dashboard after the checks pass:

```bash
pnpm --dir apps/web run dev
```

### 7. Run core tests

```bash
cd contracts/crashlab-core
cargo test --all-targets
```

### 8. Docker-based setup (alternative)

If you prefer a containerized environment (no local Node.js or Rust
installed):

```bash
# 1. Copy the Docker environment template
cp .env.docker.example .env

# 2. Start the development server
docker compose up web

# 3. Open http://localhost:3000

# To also run the fuzzing engine:
docker compose --profile core up

# To run the production-like build:
docker compose --profile prod up web-prod

# To stop:
docker compose down
```

**Troubleshooting Docker:**

- **Port conflict (3000 already in use):** Change the host port in
  `docker-compose.yml` (e.g. `"3000:3000"` → `"3001:3000"`).

- **Hot reload not working:** Ensure `WATCHPACK_POLLING=true` is set in
  your `.env` file. This enables file polling inside the container.

- **Permission errors on mounted volumes:** On Linux, ensure your user
  has read/write access to `apps/web/`. On macOS and Windows this is
  handled automatically by Docker Desktop.

- **Node_modules conflicts:** If the container's `node_modules` differs
  from your host's, rebuild with:
  ```bash
  docker compose down -v && docker compose up web
  ```

### 9. Expected first-run result

On a clean machine, a successful setup looks like this:

- `pnpm install --frozen-lockfile` completes without dependency errors
- `pnpm --dir apps/web run lint` and `pnpm --dir apps/web run build` both pass
- `cargo test --all-targets` passes in `contracts/crashlab-core`

If one of those steps fails, include the failing command and its output in
your issue or PR so maintainers can reproduce it quickly.

## Contributor debugging playbook

Use this playbook when local setup, verification, or replay commands fail.
Each symptom maps to the most likely fix plus the commands maintainers will
usually ask you to run.

### Web checks fail with `Unsupported engine` or Next.js says Node is too old

- Likely cause: your shell is using an older Node.js version than the repo expects.
- Run:

```bash
node -v
npm -v
which node
which npm
```

- Fix: switch your shell back to Node.js 22+, then reinstall and rerun the web checks:

```bash
pnpm install --frozen-lockfile
pnpm --dir apps/web run lint
pnpm --dir apps/web run build
```

### Web checks fail with `next: command not found` or `eslint: command not found`

- Likely cause: `apps/web/node_modules` is missing or only partially installed.
- Run:

```bash
rm -rf node_modules apps/web/node_modules
pnpm install --frozen-lockfile
pnpm --dir apps/web run lint
pnpm --dir apps/web run build
```

- Fix: if `pnpm install --frozen-lockfile` still fails, paste the full install error into your issue or PR instead of only the final `next` or `eslint` message.

### `cargo test --all-targets` fails before compilation starts

- Likely cause: your Rust toolchain is stale or `Cargo.lock` has unresolved local edits.
- Run:

```bash
rustc -V
cargo -V
rustup show active-toolchain
git diff -- contracts/crashlab-core/Cargo.lock
```

- Fix: if you did not intend to change dependencies, restore the lockfile and rerun the tests:

```bash
git restore contracts/crashlab-core/Cargo.lock
cd contracts/crashlab-core
cargo test --all-targets
```

### `cargo test --all-targets` compiles but fails after switching branches

- Likely cause: stale build artifacts from an older toolchain or dependency graph.
- Run:

```bash
cd contracts/crashlab-core
cargo clean
cargo test --all-targets
```

- Fix: if the failure persists, include the first Rust compiler error in your report, not only the final `could not compile` line.

### `replay-single-seed` exits non-zero with a signature or class mismatch

- Likely cause: the bundle was captured on a different commit or a materially different replay environment.
- Run:

```bash
git status --short
git rev-parse HEAD
rustc -vV | grep '^host:'
uname -sm
sed -n '1,80p' ./bundle.json
cd contracts/crashlab-core
cargo run --bin replay-single-seed -- ./bundle.json
```

- Fix: replay from a clean checkout of the same code that captured the bundle, and prefer the same OS and architecture when the bundle includes an `environment` fingerprint. For deeper replay-specific guidance, see [`docs/REPRODUCIBILITY.md`](docs/REPRODUCIBILITY.md#troubleshooting-mismatched-replays).

### Replay bundle load fails with `unsupported bundle schema version` or JSON decode errors

- Likely cause: the file is not a valid CrashLab bundle or it was produced by a newer schema than this checkout supports.
- Run:

```bash
sed -n '1,80p' ./bundle.json
cd contracts/crashlab-core
cargo test bundle_persist -- --nocapture
```

- Fix: confirm the JSON includes a top-level `schema` field, then regenerate the bundle with the current crate version or switch to a checkout that supports the bundle's schema.

### Replay result changes to `timeout`

- Likely cause: the current run is hitting a stricter wall-clock timeout than the original failure.
- Run:

```bash
grep -R -n "SimulationTimeoutConfig\|simulation_timeout_ms\|timeout_ms" contracts/crashlab-core/src README.md
cd contracts/crashlab-core
cargo test simulation -- --nocapture
```

- Fix: compare the timeout configuration used for the original failure versus your replay run, then rerun with the intended timeout before treating it as a new regression.

### What to paste when you ask for help

Include these details in one comment so maintainers can reproduce the problem faster:

```bash
git status --short
node -v
npm -v
rustc -V
cargo -V
```

Also paste the exact failing command and the first relevant error block.

## Branching and pull requests

`rebuild/product-foundation` is now the repository's **default branch** and the
integration branch for all contributions. GitHub will select it as the base for
new PRs automatically. Branch from it and target it with every PR. `main` is the
promotion/release branch and is updated only after explicit owner approval.

```bash
git switch rebuild/product-foundation
git pull origin rebuild/product-foundation
git switch -b feat/short-description     # or issue/<number>-<kebab-case-description>
```

Every PR must reference an issue, include tests for the behaviour it changes,
update documentation when behaviour changes, and pass the required checks listed
in [`docs/CI_REQUIRED_CHECKS.md`](docs/CI_REQUIRED_CHECKS.md). A PR is not merged
merely because it compiles.

Real contract execution requires the `host-runner` feature and a compiled WASM
artifact:

```bash
bash scripts/contracts/build-soroban-example.sh
cd contracts
export CRASHLAB_CONTRACT_WASM="$PWD/target/wasm32v1-none/release/soroban_example.wasm"
cargo test -p crashlab-core --features host-runner
```

The default runner is `mock` and does not execute contracts; do not use its
output as evidence about a contract.

## Pull Request process

1. **One issue per PR.** Keep scope limited to the files listed in the issue to avoid merge conflicts.
2. **PR title format.** Use [Conventional Commits](https://www.conventionalcommits.org/):
   ```
   type(area): short summary (ROADMAP-NNN)
   ```
   Examples:
   ```
   docs(root): add CONTRIBUTING.md with PR policy (ROADMAP-137)
   feat(web): add run cancellation button (ROADMAP-142)
   fix(core): handle timeout edge case in replay (ROADMAP-138)
   ```
3. **Link the issue.** Include `Closes #<issue_number>` in the PR body.
4. **Test evidence.** Include output from relevant verification commands and reproduction notes for behavior changes.
5. **API / schema / CLI changes.** If your change alters a public API, persisted schema, CLI contract, or documented maintainer workflow, call that out clearly in the PR so the next release maintainer can update [`CHANGELOG.md`](CHANGELOG.md) and run the compatibility review in [`docs/RELEASE_PROCESS.md`](docs/RELEASE_PROCESS.md).

## Labels and triage lifecycle

Maintainers apply a small, authoritative label set during triage; contributors
do not need to apply labels themselves. The labels the automation depends on are
`wave4`, exactly one `complexity:*` (`complexity:trivial` /
`complexity:medium` / `complexity:high`), and at least one `area:*`. The
reserved labels `pinned`, `security`, `backlog`, and `dependencies` must keep
their exact names because the stale workflow exempts on them.

See [`docs/LABEL_TAXONOMY.md`](docs/LABEL_TAXONOMY.md) for the full taxonomy
(purpose + owner of each prefix), the deprecated labels being retired and their
canonical replacements, and the end-to-end issue/PR lifecycle with SLA timers.

## Lockfile policy

Do not commit changes to `pnpm-lock.yaml` or `package-lock.json`. If your
change requires a dependency update, open a separate PR that only touches the
lockfile.

## package.json changes

If your PR modifies `package.json`, add a **Maintainer approval** section in the
PR body describing why the change is needed. Examples of valid reasons:

- Adding a new dependency required by the feature
- Updating a dependency to fix a security vulnerability
- Changing a script for the build or dev workflow

## Conflict of interest disclosures

If you know that an issue assignment, PR review, merge, security triage, or resolution-credit decision involves a maintainer with a personal, employment, sponsor, financial, close-collaboration, direct-competition, or prior private implementation conflict, flag it early.

- For normal issues and PRs, leave a concise public comment asking for an unconflicted maintainer.
- For private vulnerability reports, keep details in GitHub private vulnerability reporting or maintainer email. Do not move sensitive security details into a public issue or PR.
- A conflicted maintainer may provide factual context when asked, but an unconflicted maintainer must own assignment, review approval, merge, severity, disclosure timing, and credit decisions.

## Quality bar

- changes are readable and maintainable
- no dead code or placeholder logic in merged PRs
- tests cover the introduced behavior
- docs are updated when user-facing behavior changes
- **Architecture changes** (data mode, runners, storage drivers, campaign/replay flow, or system boundaries) update [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)

### Review checklist (architecture)

When a PR changes how systems fit together:

- [ ] [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) diagram / decision tree / runner matrix / lifecycle section updated
- [ ] Known gaps remain marked honestly (with issue links when available)
- [ ] [`docs/ENV.md`](docs/ENV.md) updated if new env vars were introduced (`node scripts/audit-env.mjs` green)
- [ ] [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) updated if deploy paths or gating changed

## Security Guidance for Contributors
When adding new fuzz input handling:
- Treat all input as fully adversarial: assume any data entering via `CaseSeed` is malicious.
- Validate using `SeedSchema`: all new entry points that accept external seeds must validate them against a `SeedSchema` (from `seed_validator.rs`). Use the default schema or define appropriate bounds.
- Handle validation errors gracefully: do not panic on malformed input. Return errors or skip execution with a clear log. The `validate` method returns `Result<(), Vec<SeedValidationError>>`; propagate or handle these errors.
- Do not derive storage paths from untrusted data: if your code writes artifacts, never use raw payloads, seed IDs, or user-controlled strings in filenames. Use `compute_signature_hash` to generate safe identifiers.

When modifying artifact storage:
- Sanitize filenames: if deriving a name from untrusted data, remove path separators (`/`, `\`), null bytes, and relative path components (`..`). Prefer the signature hash.
- Prevent path traversal: ensure all path constructions use a safe base directory and resolve the final path to confirm it stays within the intended directory.
- Set file permissions: when creating files or directories, set permissions explicitly (e.g., `0o644` for files, `0o755` for directories). Do not rely on default umask.
- Handle storage exhaustion: catch I/O errors such as `ENOSPC` (no space left) and fail gracefully with a clear error message.

Security review checklist for PRs touching fuzz input or artifact storage:
- [ ] All new seed entry points call `validate` with an appropriate `SeedSchema`.
- [ ] Validation errors are handled without panicking.
- [ ] No code derives filenames directly from payload or seed ID without sanitization.
- [ ] If filenames are derived from untrusted data, is there explicit sanitization (remove path separators, resolve path)?
- [ ] File creation uses explicit permissions (e.g., `OpenOptions::new().mode(0o644)`).
- [ ] Storage I/O errors are handled and do not cause silent data loss.
- [ ] New code does not introduce null-byte vulnerabilities (e.g., by passing payloads to C APIs without checks).


## Review expectations

- Maintainers prioritize active Wave issues during the sprint window
- Contributors should respond to review comments within 24 hours when possible
- Unresolved architectural debates should move to issue discussion to keep PRs focused

## Resolution policy

- If work quality is acceptable but merge is blocked for external reasons, resolve per Wave guidance so contributor effort is credited
- Move partial work to follow-up issues with clear boundaries

## Post-resolution feedback

- Leave practical, direct feedback
- Highlight what was done well and what should improve
- Keep comments specific to code and collaboration behavior
