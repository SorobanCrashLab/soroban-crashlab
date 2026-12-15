# Architecture Decision Records (ADRs)

This directory contains Architecture Decision Records (ADRs) for Soroban Faultline. We use ADRs to document significant architectural and design choices, providing context, rationale, and consequences for future maintainers and contributors.

## Current ADRs

| ADR | Title | Status | Description |
|-----|-------|--------|-------------|
| [ADR-0001](0001-two-tier-architecture.md) | Two-Tier Split Architecture | Accepted | Decouples the Rust fuzzing engine from the Next.js web dashboard. |
| [ADR-0002](0002-deterministic-replay-prng.md) | Deterministic Replay & PRNG | Accepted | Ensures 100% reproducibility of discovered crashes via XOR-shift PRNG. |
| [ADR-0003](0003-auth-matrix-testing.md) | Multi-Mode Auth Matrix Testing | Accepted | Tests seeds across Enforce, Record, and RecordAllowNonroot auth modes. |
| [ADR-0004](0004-failure-classification-taxonomy.md) | Failure Classification Taxonomy | Accepted | Categorizes and hashes failures to deduplicate crashes into distinct triage clusters. |
| [ADR-0005](0005-flaky-detection-and-ci-quarantine.md) | Flaky Detection & CI Quarantine | Accepted | Prevents unstable crashes from entering CI by detecting and quarantining flaky failures. |
| [ADR-0006](0006-pluggable-artifact-storage-and-sanitization.md) | Pluggable Artifact Storage & Sanitization | Accepted | Provides a secure, trait-based storage system for handling adversarial test artifacts. |
| [ADR-0007](0007-standalone-web-dashboard-with-mock-fallback.md) | Standalone Dashboard with Mock Fallback | Accepted | Allows frontend development without a local blockchain node or active Rust backend. |
| [ADR-0008](0008-run-lifecycle-and-checkpoint-recovery.md) | Run Lifecycle & Checkpoint Recovery | Accepted | Ensures safe cancellation and state recovery during long-running fuzzing campaigns. |
| [ADR-0009](0009-oidc-role-mapping.md) | OIDC External Auth & Role Mapping | Accepted | Hardened OIDC flow and an explicit, no-default claim→role mapping policy. |
| [ADR-0010](0010-org-project-tenancy.md) | Org → Project Tenancy | Accepted | Type-enforced tenant scoping, prefixed storage keys, isolation suite and backfill plan. |
| [ADR-0011](0011-fixture-provenance-hash-chain.md) | Fixture Provenance: Hash Chain vs. Signatures | Accepted | Tamper-evident seed → run → engine → environment provenance sealed by a SHA-256 hash chain. |
| [ADR-0012](0012-keyset-pagination-snapshot-consistency.md) | Keyset Pagination: Cursor Contract & Snapshot Consistency | Accepted | Total-order (sort_key, id) keyset paging with filter-bound, versioned cursors and property-tested no-loss/no-duplicate guarantees. |
| [ADR-0013](0013-worker-xdr-inspection.md) | Browser-worker XDR inspection | Proposed | Bounded typed decoding/editing and redacted local exports for adversarial Soroban payloads. |
| [ADR-0014](0014-capability-driven-ui-gating.md) | Capability-driven UI gating and 403 recovery | Accepted | Declarative capability checks keep unauthorized controls out of the UI while preserving a recoverable 403 path. |
| [ADR-0015](0015-product-identity-faultline.md) | Product identity: Soroban Faultline | Accepted | Adopts a name that describes finding the point where a contract fractures. |
| [ADR-0016](0016-rust-toolchain-and-wasm-target.md) | Pinned toolchain and `wasm32v1-none` | Accepted | Reproducible builds with `stellar contract build`. |
| [ADR-0017](0017-execution-modes-are-not-interchangeable.md) | Execution modes are not interchangeable | Accepted | Mock, host and RPC results are kept distinct in code and documentation. |
| [ADR-0018](0018-integration-branch-policy.md) | Integration branch policy | Accepted | `main` stays stable; work targets `rebuild/product-foundation`. |
| [ADR-0019](0019-versioned-engine-report-schema.md) | Versioned engine report schema | Proposed | A shared, validated document connects engine results to the dashboard. |

---

## How to Create an ADR

When making a significant architectural decision, create a new file in this directory following the `NNNN-short-title.md` naming convention (where `NNNN` is the next available sequence number). Use the template below.

### ADR Template

```markdown
# ADR-NNNN: [Title of the Decision]

**Status:** [Proposed | Accepted | Superseded | Deprecated]
**Date:** [YYYY-MM-DD]

## Context
Describe the problem, business drivers, technical constraints, or architectural forces that prompted this decision.

## Decision
What is the specific choice being made? Describe the technical design, patterns, or tools being adopted.

## Rationale
Why was this choice made over alternatives? What trade-offs are involved?

## Consequences
- **Positive:** What benefits does this decision bring?
- **Negative:** What are the downsides or ongoing costs?
- **Mitigations:** How will we address the negative consequences?

## Compliance & Verification
How is this decision enforced in the codebase or verified by CI/CD pipelines?
```
