# Soroban Faultline

> Formerly Soroban CrashLab. The name changed on owner approval; repository
> paths and GitHub URLs are unchanged.

Faultline drives Soroban smart contracts with deterministic adversarial inputs,
runs them through a real Soroban host, and records what the host actually
observed. A developer can build a contract to WASM, run a campaign against that
artifact, and replay a failing seed without guessing what the contract did.

It is a testing tool, not an oracle. A trap is a trap, not automatically a
vulnerability.

## The problem

Unit tests are written by the same person who wrote the contract, so they tend
to cover the same assumptions. When a contract fails under unexpected input, the
hard part is not seeing the failure — it is reproducing it and knowing whether
it came from the contract, the host, or the test harness itself.

Faultline separates those three things. Each seed carries its index and payload.
The execution mode says where the result came from. The recorded finding carries
the host diagnostics that produced its signature.

## How it works

There are three execution modes. They are not interchangeable.

| Mode | What it actually does | Use it for |
|---|---|---|
| `mock` | Generates deterministic byte payloads and hashes them. No contract is executed. | Engine self-tests and CI smoke checks. Never as evidence about a contract. |
| `host` | Deploys compiled WASM into the Soroban test host and invokes real entrypoints. | Actual contract testing. This is the mode under active development. |
| `rpc` | Currently a stub. It returns fabricated `rpc-success` results and makes no network call. | Nothing yet. Do not rely on it. |

`CRASHLAB_RUNNER=host` selects the host mode. With `CRASHLAB_CONTRACT_WASM` set,
the runner loads that artifact; otherwise it falls back to the bundled
`soroban-example` fixture. Artifacts are checked for a valid WASM header before
they reach the host.

## What exists today

| Capability | Status | Evidence |
|---|---|---|
| Deterministic PRNG and byte/block/boundary mutation | Implemented and tested | Golden seed-stream test, cross-platform replay-equivalence fixtures |
| Checkpointing, cooperative cancellation, partitioned workers | Implemented and tested | `run_resume_*` integration tests |
| Bundle persistence, signature hashing, flaky detection, corpus import/export | Implemented and tested | Dedicated Rust tests |
| Real token contract with native unit tests | Implemented and tested | 50 passing `soroban-example` tests |
| Real WASM execution through `soroban-env-host` | Implemented, recently repaired, tested | `tests/wasm_execution.rs` against a freshly compiled artifact |
| Host-derived failure classification | Partially implemented | Real diagnostics are mapped, but the default campaign path still classifies bytes |
| Host-backed replay of findings | Proposed | Current replay re-derives a signature; it does not re-execute WASM |
| RPC runner | Documented but not implemented | `rpc_runner.rs` returns explicit "not implemented" errors |
| Engine → dashboard data path | Not implemented | Dashboard reads deterministic TypeScript fixtures |
| Sentry / Prometheus integrations | Partially stubbed | Sample crash reports; simulated health check |

The full audit, including finding IDs and file:line evidence, is in
[`docs/audits/initial-repository-audit.md`](docs/audits/initial-repository-audit.md).

## Quickstart

The Rust toolchain is pinned in [`rust-toolchain.toml`](rust-toolchain.toml) to
Rust 1.95.0 with the `wasm32v1-none` target. Contracts must be built with the
Stellar CLI, not with raw `cargo build`.

```bash
# Install the pinned Stellar CLI version used in CI
cargo install --locked stellar-cli --version 26.1.0

# Install workspace dependencies
pnpm install --frozen-lockfile

# Run the Rust engine tests
cd contracts && cargo test --workspace --all-targets

# Build the example contract to WebAssembly
cd .. && bash scripts/contracts/build-soroban-example.sh
```

The build script prints the artifact path and its SHA-256. Observed output from
this checkout:

```text
✅ Build Complete
Build complete: .../contracts/target/wasm32v1-none/release/soroban_example.wasm
Set CRASHLAB_CONTRACT_WASM=.../soroban_example.wasm to execute it in the host runner.
```

The resulting module was 7,542 bytes and exported 16 functions.

## Testing a Soroban contract

Build a contract, then execute that exact artifact through the host runner:

```bash
cd contracts
export CRASHLAB_CONTRACT_WASM="$PWD/target/wasm32v1-none/release/soroban_example.wasm"

cargo test -p crashlab-core --features host-runner \
  --test wasm_execution -- --nocapture
```

Observed result on this checkout:

```text
running 2 tests
test bundled_fixture_executes_real_host_entrypoints ... ok
test freshly_compiled_artifact_executes_real_host_entrypoints ... ok
test result: ok. 2 passed; 0 failed
```

Those tests deploy the artifact into a host, call `initialize`/`balance` and
`total_supply`, and assert that the second call fails with real host diagnostics
(cpu cost, error code, frame summary). They do not assert a security finding.

The same host path can be driven from the CLI with `CRASHLAB_RUNNER=host`. Note
that the default `crashlab run start` campaign uses `mock`; set the runner
explicitly when you want contract execution.

## Findings and reproduction

A host finding records a category derived from host diagnostics — for example
`trap` for a guest abort or `contract-2` for a typed contract error. Different
builds of the same contract can legitimately report the same failure
differently; the integration tests accept either form and assert that a real
failure was observed.

Reproducibility is bounded and documented in
[`docs/reproducibility-contract.md`](docs/reproducibility-contract.md). The
seed payload, havoc mutations and signature hash are deterministic for a given
engine version. Byte-identical logs and timings are not part of the guarantee,
and only one platform currently has recorded evidence.

Do not treat a normal rejected input, a missing authorization, or a timeout as
a critical security issue. Those are expected outcomes until a contract-specific
policy says otherwise.

## Architecture

```text
CLI / CI
   │  CRASHLAB_RUNNER=mock|host|rpc
   ▼
CaseSeed → PRNG → mutators → ContractRunner
                              ├─ mock  : synthetic signature (no execution)
                              ├─ host  : compiled WASM → Soroban host → diagnostics
                              └─ rpc   : stub
   │
   ▼
taxonomy + signature hash → CaseBundle JSON → checkpoint / corpus / fixtures
   │
   └─ (planned) versioned report document → Next.js API → dashboard
```

The frontend is a Next.js 16 app under `apps/web/`. Its API layer is real, but
with no backend URL configured it serves deterministic fixture data and shows
that only in the settings screens. There is no engine-to-web bridge yet; building
one is on the roadmap.

Component boundaries and the seed's path through the code are mapped in
[`docs/contributors/architecture.md`](docs/contributors/architecture.md) and
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Supported environment

| Item | Version in this repository |
|---|---|
| Rust toolchain | 1.95.0, target `wasm32v1-none` (pinned in `rust-toolchain.toml`) |
| Soroban SDK | 22.0.0 requirement, 22.0.11 resolved (`contracts/Cargo.toml`) |
| Stellar CLI used in CI | 26.1.0 |
| Node.js / pnpm | Node 22+, pnpm 10.30.2 |
| Frontend | Next.js 16.3.5, React 19.2.3, TypeScript 5.9 |

Current stable Soroban SDK is 30.0.0. Migrating from 22.x is planned as a
separately validated change because it affects the WASM fixture, host error
mapping and replay signatures.

## Known limitations

- The default runner does not execute contracts. Real execution requires
  `--features host-runner` and `CRASHLAB_RUNNER=host`.
- The RPC runner is a stub and must not be used as evidence.
- Default `classify_failure` labels payload bytes, not observed behaviour.
- Replay re-derives a signature rather than re-executing the contract.
- Checkpoint writes use temp-file + rename but do not fsync; there is no
  previous-generation fallback after a torn write.
- The dashboard has no live engine data source and its mock state is not
  prominent.
- `pnpm exec tsc --noEmit` currently fails with 171 diagnostics, so the web
  gate cannot be required yet.
- Mutation is mostly byte-level havoc with a hand-written partial ScVal codec,
  not full Soroban XDR/spec-aware generation.

## Roadmap

The near-term order is: verified WASM execution (in progress), engine
reliability and host-derived classification, host-backed replay and regression
conversion, a versioned engine-to-web report schema, structured mutation,
benchmarks with vulnerable/fixed contract pairs, and contributor infrastructure.
The stable local backlog is [`docs/roadmap/engineering-backlog.md`](docs/roadmap/engineering-backlog.md)
(58 quality-checked issues).

## Contributing

`rebuild/product-foundation` is the repository default branch and the base for
all contributor PRs. GitHub selects it automatically. `main` is the
promotion/release branch and is updated only after explicit owner approval.

```bash
git switch rebuild/product-foundation
git pull origin rebuild/product-foundation
git switch -c feat/short-description

# make changes

cargo fmt --all -- --check
cd contracts && cargo test --workspace --all-targets
```

See [`CONTRIBUTING.md`](CONTRIBUTING.md), the
[PR template](.github/pull_request_template.md) and
[`docs/CI_REQUIRED_CHECKS.md`](docs/CI_REQUIRED_CHECKS.md).

## Security

Do not open a public issue for a security problem. Use GitHub private
vulnerability reporting. See [`SECURITY.md`](SECURITY.md) and the
[threat model](docs/security/threat-model-v2.md).

## License

MIT. See [`LICENSE`](LICENSE).

## Acknowledgements

Built for the Stellar Soroban ecosystem. The name "Faultline" refers to the
point where material fractures — and to the tool's job of finding it.
