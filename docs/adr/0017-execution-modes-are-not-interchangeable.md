# ADR 0017: Execution modes are not interchangeable

**Status:** Accepted
**Date:** 2026-12-14

## Context

The engine exposes `mock`, `host` and `rpc` modes through `CRASHLAB_RUNNER`. The
audit found that a default campaign never executes a contract: `MockRunner`
fabricates a signature from payload bytes, and the RPC runner is an explicit
stub. Documentation described all three as "Real" in a runner matrix.

## Problem

Users cannot tell from a finding whether a contract was executed, a byte pattern
was labelled, or a stub returned a placeholder. That invalidates any security
interpretation of the result.

## Options considered

1. Keep one default mode and describe all outputs as equivalent.
2. Rename modes and keep behaviour unchanged.
3. Keep the three modes but state precisely what each does, make real host
   execution testable and required in CI, and reject fabricated RPC results as
   evidence.

## Decision

Option 3. Mock is explicitly a simulation for engine self-tests. Host executes
compiled WASM through `soroban-env-host` and is the only mode that produces
contract evidence. RPC remains a stub and is excluded from evidence. Every
user-facing output and document must name the mode. A compiled-WASM integration
test exercises the host path, and `wasm.yml` makes it a required check.

## Consequences

- **Positive:** Findings can be audited back to a host observation; the README
  no longer implies that every campaign tests a contract.
- **Negative:** The default `crashlab run start` output loses its previous
  apparent significance until users opt into host mode.
- **Mitigations:** Make host execution the default once classification and
  replay are host-backed; until then, label mock output in the CLI and docs.

## Alternatives rejected

Option 1 is dishonest. Option 2 changes words but not the underlying conflation.

## Verification

`contracts/crashlab-core/tests/wasm_execution.rs` deploys a freshly compiled
artifact and asserts host-derived diagnostics. Audit finding AUD-001 tracks
making host mode the default.
